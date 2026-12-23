/**
 * This oracle owns a pooled live query's promise over a source whose first
 * load failed: it shows what the live-query Collection created for the same
 * query at the same moment shows, checked on its observer's snapshot after
 * every step. It owns `createPooledLiveQuery` and the view's own `reload()`.
 *
 * ```ts
 * createPooledLiveQuery(query) // over a failed source → status 'error', no rows
 * publicCollection.reload()     // → its source loads again: 'ready', its rows
 * another view's reload()       // → a view that did not reload stays 'error' with no rows
 * ```
 *
 * Why is a pooled view more than a window on its partition? The partition
 * holds every row the source delivered, and a write the sync adapter makes
 * after its own `fail()` still reaches it, so a view that reads its group
 * shows rows the live-query Collection it stands in for never receives. The
 * live-query Collection created over a failed source receives nothing until
 * its own `reload()` restarts it, which reloads the source; one that did not
 * reload stays at `error` even after another reload loaded the source.
 *
 * The source is the conformance suite's controlled source: its first run
 * fails, a write after that applies to it, and every later run writes the
 * rows it holds as one snapshot and marks it ready. A peer is a query
 * `eq(team, literal)`; it is held from the moment it is created over the
 * failed source until it reloads.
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
 * after each step settles and right after a view's own reload. An app status
 * listener that throws subscribes first to every view and Collection. The
 * check compares the pooled view with the model and with the live-query
 * Collection, and the live-query Collection with the model.
 *
 * Limits: one eager source of up to four rows on two teams whose first run
 * fails, at once or after it loaded; up to three peers; no crash, unmount or
 * residual conjunct; a reload only through a peer's own Collection, never
 * the source's alone; health is judged only by whether each root shows an
 * `error`, and not after a cleanup; the throwing app listener is on status
 * changes only.
 */
import fc from 'fast-check'
import { createCollection } from '../../src/collection/index.js'
import { createLiveQueryObserver } from '../../src/live-query-observer.js'
import { getPublicCollection } from '../../src/live-query-primitives.js'
import { Query } from '../../src/query/builder/index.js'
import { createLiveQueryCollection, eq } from '../../src/query/index.js'
import { createPooledLiveQuery } from '../../src/query/pooled-live-query.js'
import { makeControlledSource } from '../conformance/controlled-source'
import { corruptAt } from '../conformance/trace-edits'
import { oracleRuns } from '../oracle-config'
import { differs, oracleProperty, pass, violation } from '../oracle-property'
import { rethrowOracleFailure } from '../oracle-assertion-adapter'
import { withOracleCleanup } from '../utils.js'
import type { Observation, Verdict } from '../oracle-property'
import type { Collection } from '../../src/collection/index.js'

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
// or a cleanup of the source with its dependents, which ends the history.
// `resolve` drops a failure of a source that is not loading, a mount of a
// mounted peer, a reload of an unmounted peer or while the source still
// loads, a `reload-write` of a peer that is not held, a drain step of a
// peer whose reload reconciles no changes or selects no row, a cleanup
// step whose reload reconciles no changes, and a second direct dance of a
// peer that already danced one.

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
  // The reload's ready listener inserts a row, which queues behind the
  // reconciliation; the view's first change subscriber deletes that row when
  // its own queued insert runs, during the drain. The delete must wait
  // behind every queued insert, or a subscriber that has not seen the insert
  // receives a delete of a row it does not hold.
  | { kind: `reload-drain-write`; peer: number }
  // The reload's ready listener inserts a row, which queues behind the
  // reconciliation; during the drain of that insert the peer's granular
  // subscriber deletes a row it holds, releases its subscription (detaching
  // the observer), restores the row while it is detached, and subscribes
  // again. The queued delete belongs to the attachment that made it: the
  // reattached subscriber seeds from the restored rows and must receive no
  // delete from the retired attachment.
  | { kind: `reload-drain-detach`; peer: number }
  // The reload's ready listener inserts a row, which queues behind the
  // reconciliation; during the drain of that insert, one of two
  // registrations of the same direct subscriber function deletes a row,
  // retires, and - along the resubscribe axis - registers that same
  // function again. A queued delivery belongs to the registration that
  // queued it, not to the function it shares: the retired registration's
  // delete must not reach its replacement, and the surviving registration
  // must keep every delivery its own subscription queued.
  | { kind: `reload-drain-shared`; peer: number; resubscribe: boolean }
  // The reload's ready listener inserts a row, which queues behind the
  // reconciliation; during the drain of that insert a direct subscriber
  // writes another row and requests the source's cleanup with dependents,
  // ending the view before the drain reaches its write. A queued delivery
  // does not follow its view's end: the write's delta reaches no consumer.
  | { kind: `reload-drain-cleanup`; peer: number }
  | { kind: `cleanup` }
type FailureHistory = {
  start: `fails` | `loading`
  peers: Array<Team>
  mounted: number
  steps: Array<Step>
}

const MAX_PEERS = 3
const team = fc.constantFrom(...TEAMS)
const peer = fc.nat({ max: MAX_PEERS - 1 })
const failureHistory: fc.Arbitrary<FailureHistory> = fc.record({
  start: fc.constantFrom(`fails` as const, `loading` as const),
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
      fc.record({ kind: fc.constant(`reload-drain-write` as const), peer }),
      fc.record({ kind: fc.constant(`reload-drain-detach` as const), peer }),
      fc.record({
        kind: fc.constant(`reload-drain-shared` as const),
        peer,
        resubscribe: fc.boolean(),
      }),
      fc.record({ kind: fc.constant(`reload-drain-cleanup` as const), peer }),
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
//   and stops being held when its own Collection reloads, which loads the
//   source again (law 16, decisions 13 and 18; error-handling: a query at
//   `error` "no longer updates").
// - A held peer shows `error`, with its own failure as its root `error`; any
//   other shows `loading` while the source loads and `ready` after, with no
//   root `error` and the rows whose team is its literal.
// - A write a `ready` listener makes during a reload applies once, after the
//   reload; a cleanup with dependents ends every peer `cleaned-up` with no
//   rows, as it ends its live query. A granular subscriber receives each
//   change once and folds to the rows the peer shows; a cleanup sends it no
//   deletes, so it still folds to the rows the peer showed before.
// - A queued delivery belongs to the attachment that queued it: the drain's
//   delete and restore cancel in the source, and a granular subscriber that
//   releases its subscription between them seeds from the restored rows when
//   it subscribes again, receiving no delete from its retired attachment.
// - A queued delivery belongs to the registration that queued it, not to the
//   function two registrations share: a direct subscriber's two
//   registrations of one function receive the reconciliation once (the
//   delivery set collapses them), and each of their queued deliveries runs
//   for that registration alone - the retired one's delete reaches no
//   replacement, and the survivor's deliveries are never dropped for a
//   retirement that is not its own.
// - A queued delivery does not follow its view's end: the end arrives
//   during the drain's first queued run, so every delivery the drain
//   still holds - the ready listener's insert and the dance's write -
//   reaches no consumer of that view, which folds to the rows its reload
//   showed; other peers keep what the source shows at the end.
// - A reload's reconciliation delivers the value difference between the
//   rows the view held and its group's rows: a row whose value did not
//   change delivers no change, and a reload that reconciles no changes
//   delivers no change batch at all. A reloaded source that rewrites a
//   row with an equal value is not a change (decision by Kyle Mathews,
//   GitHub KyleAMathews, 2026-12-18, #2607; same rule as a Collection's
//   own row values, `sameRowValue`).

type Row = { id: string; team: Team }
type PlanStep =
  | { kind: `insert` | `update` | `delete`; row: Row }
  | { kind: `fail` }
  | { kind: `mount`; peer: number }
  | { kind: `reload`; peer: number }
  | {
      kind: `reload-write` | `reload-delete` | `reload-drain-write`
      peer: number
      row: Row
    }
  | {
      kind: `reload-drain-detach`
      peer: number
      row: Row
      target: Row
    }
  | {
      kind: `reload-drain-shared`
      peer: number
      row: Row
      target: Row
      resubscribe: boolean
    }
  | {
      kind: `reload-drain-cleanup`
      peer: number
      row: Row
      target: Row
    }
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
  | `view created after a reload`
  | `held row deleted, then reloaded`
  | `write in a reload's ready notification`
  | `write in a reload's drain`
  | `an observer reattaches during a reload's drain`
  | `two registrations of one callback share a reload's drain`
  | `a queued write does not follow its view's end`
  | `delete in a reload's ready notification`
  | `reload reconciliation delivers to a throwing subscriber`
  | `a held view reloads unchanged rows`
  | `cleanup ends a view that holds rows`
const states: ReadonlyArray<FailureState> = [
  `view created before its source failed`,
  `view at error keeps its rows through a write`,
  `view created over a failed source`,
  `held view takes no write`,
  `view reloaded after its source failed`,
  `held view beside a reloaded one`,
  `view created after a reload`,
  `held row deleted, then reloaded`,
  `write in a reload's ready notification`,
  `write in a reload's drain`,
  `an observer reattaches during a reload's drain`,
  `two registrations of one callback share a reload's drain`,
  `a queued write does not follow its view's end`,
  `delete in a reload's ready notification`,
  `reload reconciliation delivers to a throwing subscriber`,
  `a held view reloads unchanged rows`,
  `cleanup ends a view that holds rows`,
]
type FailureExpected = {
  checkpoints: Array<{ checkpoint: string; peers: Array<PeerOwed> }>
  reached: Set<FailureState>
  /** Marker deliveries the direct dance counted, by peer. */
  direct: Record<string, Record<string, number>>
  /**
   * Whether each plain `reload` step's reconciliation delivered a change
   * batch: 1 when the value difference between the view's held rows and
   * its group's rows was non-empty, 0 otherwise, one entry per executed
   * plain reload step, in step order.
   */
  reconcile: Array<0 | 1>
}

const rowValue = (row: Row) => JSON.stringify({ id: row.id, team: row.team })

function replay(history: FailureHistory): {
  plan: FailurePlan
  expected: FailureExpected
} {
  const reached = new Set<FailureState>()
  let rows: Array<Row> = []
  let next = 0
  let phase: `loading` | `error` | `ready` | `cleaned-up` =
    history.start === `fails` ? `error` : `loading`
  // Each mounted peer's held rows, or undefined while it follows the source.
  const held = new Map<number, Array<string> | undefined>()
  // Rows a held peer held that the source deleted, until it reloads.
  const deletedWhileHeld = new Map<number, boolean>()
  // The rows each peer's granular subscriber folds to after a cleanup.
  const folded = new Map<number, Array<string>>()
  // Marker deliveries each peer's direct dance counted, by peer id.
  const direct: Record<string, Record<string, number>> = {}
  // Whether each plain reload step's reconciliation delivers a batch.
  const reconcile: Array<0 | 1> = []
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
  // Whether a held view's reload reconciles changes: the value difference
  // between the rows it held and its group's rows now. A reload that
  // reconciles no changes delivers no change batch (decision by Kyle
  // Mathews, GitHub KyleAMathews, 2026-12-18, #2607).
  const reload = (index: number): boolean => {
    const rowsHeld = held.get(index)
    const reconciles =
      rowsHeld !== undefined &&
      JSON.stringify(rowsHeld) !== JSON.stringify(selection(index))
    if (rowsHeld !== undefined) {
      reached.add(`view reloaded after its source failed`)
      // The reconciliation delivers the difference between the held rows
      // and the group's rows now, so the view's throwing subscriber
      // receives that batch.
      if (reconciles)
        reached.add(`reload reconciliation delivers to a throwing subscriber`)
      else reached.add(`a held view reloads unchanged rows`)
    }
    if (deletedWhileHeld.get(index))
      reached.add(`held row deleted, then reloaded`)
    deletedWhileHeld.delete(index)
    phase = `ready`
    held.set(index, undefined)
    return reconciles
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
          rowsHeld !== undefined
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
        // A plain reload's reconciliation is judged exactly (below); the
        // write variants queue a ready listener's row behind theirs, which a
        // first-batch observation could not tell from the reconciliation.
        reconcile.push(reload(raw.peer) ? 1 : 0)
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
        } else if (raw.kind === `reload-drain-write`) {
          // The write fires from a change listener's first reconciled batch,
          // so it happens only when the reconciliation delivers changes: the
          // rows the view held differ from its group's rows now.
          const heldRows = held.get(raw.peer)
          const reconciles =
            heldRows !== undefined &&
            JSON.stringify(heldRows) !== JSON.stringify(selection(raw.peer))
          if (reconciles) {
            reload(raw.peer)
            reached.add(`write in a reload's drain`)
            const row = { id: `r${next++}`, team: history.peers[raw.peer]! }
            // The ready listener inserts the row and the change listener
            // deletes it again; every subscriber must see the insert before
            // the delete, so the rows end where they began.
            planned = { kind: `reload-drain-write`, peer: raw.peer, row }
            pooledRead = true
          }
        } else if (raw.kind === `reload-drain-detach`) {
          // The dance needs a reconciliation that delivers changes and a row
          // the view selects: the ready listener's insert runs in the drain,
          // and the granular subscriber can detach and reattach around a
          // delete and restore of that row while the queue stays open.
          const heldRows = held.get(raw.peer)
          const reconciles =
            heldRows !== undefined &&
            JSON.stringify(heldRows) !== JSON.stringify(selection(raw.peer))
          if (reconciles && selected) {
            reload(raw.peer)
            reached.add(`an observer reattaches during a reload's drain`)
            const row = { id: `r${next++}`, team: history.peers[raw.peer]! }
            rows = [...rows, row]
            // The dance's delete and restore cancel, so the rows end where
            // they began; the reattached subscriber seeds from them.
            planned = {
              kind: `reload-drain-detach`,
              peer: raw.peer,
              row,
              target: selected,
            }
            pooledRead = true
          }
        } else if (raw.kind === `reload-drain-shared`) {
          // The dance needs what the detach dance needs, and a peer that has
          // not danced yet: two registrations of one direct function retire
          // and re-register around a delete and restore during the drain.
          const heldRows = held.get(raw.peer)
          const reconciles =
            heldRows !== undefined &&
            JSON.stringify(heldRows) !== JSON.stringify(selection(raw.peer))
          if (
            reconciles &&
            selected &&
            direct[String(raw.peer)] === undefined
          ) {
            reload(raw.peer)
            reached.add(
              `two registrations of one callback share a reload's drain`,
            )
            const row = { id: `r${next++}`, team: history.peers[raw.peer]! }
            rows = [...rows, row]
            // The dance's delete and restore cancel, so the rows end where
            // they began. The registrations count only their dance's markers:
            // the ready insert reaches both live registrations (and the
            // replacement's seed, when it re-registers with the initial
            // state), while the delete reaches only the surviving
            // registration - the retired one's queued delete is dropped.
            direct[String(raw.peer)] = {
              [`insert:${row.id}`]: raw.resubscribe ? 3 : 2,
              [`delete:${selected.id}`]: 1,
            }
            planned = {
              kind: `reload-drain-shared`,
              peer: raw.peer,
              row,
              target: selected,
              resubscribe: raw.resubscribe,
            }
            pooledRead = true
          }
        } else if (raw.kind === `reload-drain-cleanup`) {
          // The dance needs a reconciliation that delivers changes: during
          // the drain of the ready listener's insert, a direct subscriber
          // writes another row and requests the source's cleanup with
          // dependents, ending the view before the drain reaches the
          // write. A queued delivery does not follow its view's end.
          const heldRows = held.get(raw.peer)
          const reconciles =
            heldRows !== undefined &&
            JSON.stringify(heldRows) !== JSON.stringify(selection(raw.peer))
          if (reconciles) {
            reload(raw.peer)
            // The danced peer's subscribers fold to the rows its reload
            // showed: the end arrives during the drain's first queued run,
            // so every delivery the drain still holds - the ready
            // listener's insert and the dance's write - reaches no
            // consumer of that view. Other peers keep what the source
            // shows at the end, which their own views delivered.
            const foldedAtReload = selection(raw.peer)
            const row = { id: `r${next++}`, team: history.peers[raw.peer]! }
            rows = [...rows, row]
            const target = { id: `r${next++}`, team: history.peers[raw.peer]! }
            rows = [...rows, target]
            for (const index of held.keys())
              folded.set(
                index,
                index === raw.peer ? foldedAtReload : shown(index),
              )
            phase = `cleaned-up`
            reached.add(`a queued write does not follow its view's end`)
            planned = {
              kind: `reload-drain-cleanup`,
              peer: raw.peer,
              row,
              target,
            }
            pooledRead = true
          }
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
    if (values.includes(true) && values.includes(false))
      reached.add(`held view beside a reloaded one`)
    // The reloaded view is read as soon as its own reload settles, before the
    // live-query Collection's reload could load the source for it.
    if (pooledRead) {
      const index = (planned as { peer: number }).peer
      checkpoints.push({
        checkpoint: `step ${steps.length} pooled`,
        peers: owed(``).peers.filter((entry) => entry.peer === index),
      })
    }
    checkpoints.push(owed(`step ${steps.length}`))
    steps.push(planned)
  }
  return {
    plan: { history, mounted, steps },
    expected: { checkpoints, reached, direct, reconcile },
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
// counts those reports. Every view also carries an app change subscriber
// that throws, attached before its observers: it receives the rows a reload
// reconciles, and its throw must change nothing for the view's other
// subscribers or the reload itself (issue #2602, the DOM EventTarget
// model); the driver counts one uncaught report per call. The view is
// observed in wholesale mode, as the
// adapters observe it, and by a granular subscriber that folds its changes
// and records each one that contradicts what it holds. A reload calls the
// view's public Collection's `reload()`, reads the view, then reloads the
// live-query Collection; each reloads the source. Each checkpoint records,
// as sorted row values, the view's snapshot and folded rows, the live-query
// Collection's rows and status, and whether each root shows an `error`.

type Side = { status: unknown; rows: Array<string>; rootError: boolean }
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
let serial = 0

const appStatusListenerError = `app status listener threw`
function throwingStatusListener(): void {
  throw new Error(appStatusListenerError)
}
const appChangeListenerError = `app change listener threw`
// A view's app change subscriber, standing for a component whose render
// path has a bug; the driver counts its calls and their uncaught reports.
function throwingChangeListener(): void {
  throw new Error(appChangeListenerError)
}
// Swallows the uncaught reports of the throwing app listeners, which core
// queues as microtasks, counting each by its message; any other error
// still throws.
function swallowAppListenerErrors(): {
  reports: (message: string) => number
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
          message !== appStatusListenerError &&
          message !== appChangeListenerError
        )
          throw error
        counts.set(message, (counts.get(message) ?? 0) + 1)
      }
    })
  return {
    reports: (message) => counts.get(message) ?? 0,
    restore: () => {
      globalThis.queueMicrotask = original
    },
  }
}

async function runFailure(
  plan: FailurePlan,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const capture = swallowAppListenerErrors()
  const restore = capture.restore
  // How many batches the views' throwing change subscribers received.
  let changeListenerCalls = 0
  // The ready listener's inserts and the drain reactor's deletes, observed
  // so a history that skips them cannot credit its declared state.
  let drainInserts = 0
  let drainDeletes = 0
  // Dances a reload's drain ran: a granular subscriber's detach and reattach
  // around a delete and restore, observed so a history that skips one cannot
  // credit its declared state.
  let drainDances = 0
  // Closings a reload's drain ran: a write followed by the source's
  // cleanup with dependents, observed so a history that skips one cannot
  // credit its declared state.
  let drainClosings = 0
  // The marker deliveries each peer's direct dance counted, by peer id.
  const directDeliveries: Record<string, Record<string, number>> = {}
  // Batches a reload reconciliation delivered to a throwing subscriber.
  let reconcileBatches = 0
  // Whether a view's own reload is reconciling its held rows right now.
  let reconciling = false
  // Whether the current reload window's reconciliation batch was seen.
  let reconcileSeen = false
  // Whether each plain reload step's window delivered a first change
  // batch: the reconciliation's own, judged against the model's value
  // difference between the view's held rows and its group's rows.
  const reloadBatches: Array<0 | 1> = []
  const source = makeControlledSource<Row>(
    createCollection,
    `pooled-failure-${serial++}`,
    { rows: [], start: plan.history.start, syncMode: `eager` },
  )
  type Peer = {
    view: ReturnType<typeof createPooledLiveQuery>
    reference: ReturnType<typeof createLiveQueryCollection>
    observer: ReturnType<typeof createLiveQueryObserver<any, any>>
    granular: ReturnType<typeof createLiveQueryObserver<any, any>>
    folded: Map<string | number, unknown>
    violations: Array<string>
  }
  const peers = new Map<number, Peer>()
  // Each mounted view's throwing app change subscriber's stop.
  const throwingChanges = new Map<number, () => void>()
  // Each mounted view's dormant drain reactor (see mount).
  const drainReactors = new Map<
    number,
    { arm: (row: Row) => void; stop: () => void }
  >()
  // Each mounted view's dormant drain dancer (see mount): it arms the
  // granular subscriber with the rows a detach step uses.
  const drainDancers = new Map<
    number,
    { arm: (row: Row, target: Row) => void }
  >()
  // Each mounted view's dormant drain closer (see mount): it arms the
  // direct subscriber with the rows a cleanup step uses.
  const drainClosers = new Map<
    number,
    { arm: (row: Row, target: Row) => void; stop: () => void }
  >()
  await withOracleCleanup(async () => {
    const query = (literal: Team) => (q: any) =>
      q
        .from({ r: source.collection })
        .where(({ r }: any) => eq(r.team, literal))
    const mount = (index: number) => {
      const literal = plan.history.peers[index]!
      const view = createPooledLiveQuery(query(literal)(new Query()))!
      ;(view as unknown as Collection).on(
        `status:change`,
        throwingStatusListener,
      )
      // A dormant change subscriber attached before every other listener:
      // once armed with a row, it deletes that row when the row's own insert
      // reaches it, which a reload delivers from the queue during its
      // drain (issue #2602's review: a write during the drain must not
      // overtake a queued delivery).
      let armedRow: Row | undefined
      const offReactor = (
        view as unknown as {
          subscribeChanges: (
            callback: (changes: Array<{ key: string | number }>) => void,
          ) => { unsubscribe: () => void }
        }
      ).subscribeChanges((changes) => {
        if (!armedRow) return
        if (!changes.some((change) => change.key === armedRow!.id)) return
        const row = armedRow
        armedRow = undefined
        drainDeletes++
        source.remove(row)
      }).unsubscribe
      drainReactors.set(index, {
        arm: (row) => {
          armedRow = row
        },
        stop: offReactor,
      })
      // A dormant drain closer: once armed with the ready listener's row
      // and a row of its own, when the insert reaches it during the
      // drain it writes its row and requests the source's cleanup with
      // dependents - the view ends before the drain reaches the write (a
      // queued delivery does not follow its view's end).
      let closing: { row: Row; target: Row } | undefined
      const offCloser = (
        view as unknown as {
          subscribeChanges: (
            callback: (changes: Array<{ key: string | number }>) => void,
          ) => { unsubscribe: () => void }
        }
      ).subscribeChanges((changes) => {
        const dance = closing
        if (!dance) return
        if (!changes.some((change) => change.key === dance.row.id)) return
        const { target } = dance
        closing = undefined
        drainClosings++
        source.insert(target)
        void source.collection.cleanup({ dependents: true })
      }).unsubscribe
      drainClosers.set(index, {
        arm: (row: Row, target: Row) => {
          closing = { row, target }
        },
        stop: offCloser,
      })
      // The throwing app change subscriber attaches before the observers,
      // so a delivery that stops at its throw leaves them without the batch.
      const offThrowingChange = (
        view as unknown as {
          subscribeChanges: (callback: () => void) => {
            unsubscribe: () => void
          }
        }
      ).subscribeChanges(() => {
        changeListenerCalls++
        // The FIRST batch inside a reload window is the reconciliation's
        // row diff; the queued insert and delete that follow are ordinary
        // writes, so only that first one credits the reconciliation state.
        if (reconciling && !reconcileSeen) {
          reconcileBatches++
          reconcileSeen = true
        }
        throwingChangeListener()
      }).unsubscribe
      throwingChanges.set(index, offThrowingChange)
      const observer = createLiveQueryObserver(view as any, {
        mode: `wholesale`,
      })
      observer.subscribe(() => {})
      const granular = createLiveQueryObserver(view as any)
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
      }
      // A dormant drain dancer on the granular subscriber: once armed with
      // the ready listener's row and a row the view selects, when the batch
      // that carries that row's insert reaches the subscriber during a
      // reload's drain, it deletes the selected row (queueing behind the
      // drain), releases its subscription - detaching the observer from the
      // view - restores the row while the observer is detached, and
      // subscribes again. The queued delete belongs to the attachment that
      // queued it: the reattached subscriber seeds from the restored rows
      // and must receive no delete from the retired attachment.
      let dance: { row: Row; target: Row } | undefined
      let granularRelease = () => {}
      const granularListener = (changes: unknown) => {
        const batch = (changes ?? []) as Array<{
          type: string
          key: string | number
          value: unknown
        }>
        for (const change of batch) {
          const has = entry.folded.has(change.key)
          if (change.type === `insert` ? has : !has)
            entry.violations.push(`${change.type} ${String(change.key)}`)
          if (change.type === `delete`) entry.folded.delete(change.key)
          else entry.folded.set(change.key, change.value)
        }
        if (!dance || !batch.some((change) => change.key === dance!.row.id))
          return
        const { target } = dance
        dance = undefined
        drainDances++
        source.remove(target)
        granularRelease()
        // The reattached subscription seeds from the view's rows, so its
        // fold starts over with them.
        entry.folded.clear()
        source.insert(target)
        granularRelease = granular.subscribe(granularListener)
      }
      granularRelease = granular.subscribe(granularListener)
      drainDancers.set(index, {
        arm: (row, target) => {
          dance = { row, target }
        },
      })
      entry.reference.on(`status:change`, throwingStatusListener)
      entry.reference.subscribeChanges(() => {})
      peers.set(index, entry)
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
      observe(
        checkpoint,
        [...peers.entries()].map(([index, entry]) => seen(index, entry)),
      )
    }
    plan.mounted.forEach(mount)
    await record(`mount`)
    for (const [index, step] of plan.steps.entries()) {
      if (step.kind === `fail`) source.fail(new Error(`first load failed`))
      else if (step.kind === `mount`) mount(step.peer)
      else if (step.kind === `cleanup`)
        await source.collection.cleanup({ dependents: true })
      else if (
        step.kind === `reload` ||
        step.kind === `reload-write` ||
        step.kind === `reload-delete` ||
        step.kind === `reload-drain-write` ||
        step.kind === `reload-drain-detach` ||
        step.kind === `reload-drain-shared` ||
        step.kind === `reload-drain-cleanup`
      ) {
        const entry = peers.get(step.peer)!
        const write = step.kind === `reload` ? undefined : step
        let written = !write
        // The drain write fires from the view's first reconciled batch, while
        // the reload drains its queued deliveries; the ready write fires
        // from the status change that ends the hold.
        const off: Array<() => void> = []
        if (write?.kind === `reload-drain-write`) {
          // The ready listener's insert queues behind the reconciliation;
          // the first change subscriber deletes the row during the drain of
          // that queue, so a delete that overtakes a queued insert shows as
          // a delete of a row the subscriber does not hold.
          drainReactors.get(step.peer)?.arm(write.row)
          off.push(
            (entry.view as unknown as Collection).on(
              `status:change`,
              ({ status }) => {
                if (written || status !== `ready`) return
                written = true
                drainInserts++
                source.insert(write.row)
              },
            ),
          )
        } else if (write?.kind === `reload-drain-detach`) {
          // The ready listener's insert queues behind the reconciliation;
          // the granular subscriber's dance (see mount) fires on that
          // insert's own batch during the drain of that queue, so a queued
          // delete that reaches the retired attachment's successor shows as
          // a delete of a row the reattached subscriber holds.
          drainDancers.get(step.peer)?.arm(write.row, write.target)
          off.push(
            (entry.view as unknown as Collection).on(
              `status:change`,
              ({ status }) => {
                if (written || status !== `ready`) return
                written = true
                source.insert(write.row)
              },
            ),
          )
        } else if (write?.kind === `reload-drain-shared`) {
          // Two registrations of one direct subscriber function, subscribed
          // for this step alone. They count only the dance's markers: the
          // ready listener's insert and the dance's delete of its target.
          // The dance fires on the first registration's own queued insert
          // batch, during the drain - it deletes the target, retires that
          // registration, and along the plan's axis registers the same
          // function again, which seeds from the rows the dance's writes
          // left - then restores the target. The retired registration's
          // queued delete must reach no replacement, and the surviving
          // registration must keep every delivery its own subscription
          // queued.
          const counts: Record<string, number> = {}
          let fired = false
          const shared = (changes: unknown) => {
            const batch = (changes ?? []) as Array<{
              type: string
              key: string | number
            }>
            for (const change of batch) {
              if (
                change.key !== write.row.id &&
                !(change.key === write.target.id && change.type === `delete`)
              )
                continue
              const key = `${change.type}:${String(change.key)}`
              counts[key] = (counts[key] ?? 0) + 1
            }
            if (fired || !batch.some((change) => change.key === write.row.id))
              return
            fired = true
            source.remove(write.target)
            // The first registration's handle; the array holds it by the
            // time any queued batch can reach this dance.
            directStops[0]?.()
            if (write.resubscribe) {
              directStops[0] = (
                entry.view as unknown as {
                  subscribeChanges: (
                    callback: (changes: unknown) => void,
                    options: { includeInitialState?: boolean },
                  ) => { unsubscribe: () => void }
                }
              ).subscribeChanges(shared, {
                includeInitialState: true,
              }).unsubscribe
            }
            source.insert(write.target)
          }
          const directStops: Array<() => void> = [
            (
              entry.view as unknown as {
                subscribeChanges: (callback: (changes: unknown) => void) => {
                  unsubscribe: () => void
                }
              }
            ).subscribeChanges(shared).unsubscribe,
            (
              entry.view as unknown as {
                subscribeChanges: (callback: (changes: unknown) => void) => {
                  unsubscribe: () => void
                }
              }
            ).subscribeChanges(shared).unsubscribe,
          ]
          off.push(() => {
            for (const stop of directStops) stop()
            directDeliveries[String(step.peer)] = counts
          })
          off.push(
            (entry.view as unknown as Collection).on(
              `status:change`,
              ({ status }) => {
                if (written || status !== `ready`) return
                written = true
                source.insert(write.row)
              },
            ),
          )
        } else if (write?.kind === `reload-drain-cleanup`) {
          // The ready listener's insert queues behind the reconciliation;
          // the direct closer (see mount) fires on that insert's own
          // batch during the drain, writes its row, and requests the
          // source's cleanup with dependents - so a queued write that
          // follows its view's end shows as an extra row in the granular
          // subscriber's fold.
          drainClosers.get(step.peer)?.arm(write.row, write.target)
          off.push(
            (entry.view as unknown as Collection).on(
              `status:change`,
              ({ status }) => {
                if (written || status !== `ready`) return
                written = true
                source.insert(write.row)
              },
            ),
          )
        } else {
          off.push(
            (entry.view as unknown as Collection).on(
              `status:change`,
              ({ status }) => {
                if (written || status !== `ready`) return
                written = true
                if (write!.kind === `reload-write`) source.insert(write!.row)
                else source.remove(write!.row)
              },
            ),
          )
        }
        const wasReconciling = reconciling
        const wasReconcileSeen = reconcileSeen
        reconciling = true
        reconcileSeen = false
        // A plain reload's window holds only the reconciliation's batch:
        // its ready listener writes nothing, so the first batch the
        // throwing subscriber receives, if any, is the reconciliation's
        // own.
        const batchesBefore = reconcileBatches
        try {
          await getPublicCollection(entry.view)!.reload()
        } finally {
          reconciling = wasReconciling
          reconcileSeen = wasReconcileSeen
        }
        if (step.kind === `reload`)
          reloadBatches.push(reconcileBatches > batchesBefore ? 1 : 0)
        for (const stop of off) stop()
        observe(`step ${index} pooled`, [seen(step.peer, entry)])
        // The cleanup dance ends the source mid-reload: the reference
        // Collection must not restart it.
        if (step.kind !== `reload-drain-cleanup`) await entry.reference.reload()
      } else if (step.kind === `insert`) source.insert(step.row)
      else if (step.kind === `update`) source.update(step.row)
      else source.remove(step.row)
      await record(`step ${index}`)
    }
    await settle()
    observe(`app change listener reports`, {
      calls: changeListenerCalls,
      reports: capture.reports(appChangeListenerError),
      drainInserts,
      drainDeletes,
      drainDances,
      drainClosings,
      reconcileBatches,
    })
    observe(`direct drain deliveries`, directDeliveries)
    observe(`reload reconciliation batches`, reloadBatches)
  }, [
    () =>
      peers.forEach(({ observer, granular }, index) => {
        observer.dispose()
        granular.dispose()
        throwingChanges.get(index)?.()
        drainReactors.get(index)?.stop()
        drainClosers.get(index)?.stop()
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
  // A view's throwing change subscriber changes nothing (issue #2602): one
  // uncaught report per call, and the reload that reconciles a held view
  // still delivers to the view's other subscribers, which the checkpoints
  // above compare.
  const reports = trace.find(
    (entry) => entry.checkpoint === `app change listener reports`,
  )?.value as
    | {
        calls: number
        reports: number
        drainInserts: number
        drainDeletes: number
        drainDances: number
        drainClosings: number
        reconcileBatches: number
      }
    | undefined
  if (!reports)
    return violation(
      `app change listener reports`,
      `the driver recorded no report counts`,
      `throwing change subscriber`,
    )
  // The declared states' events, observed: a write-in-drain history must
  // have inserted and deleted its row, and a reconciliation state must
  // have delivered a batch to the throwing subscriber.
  if (expected.reached.has(`write in a reload's drain`)) {
    if (reports.drainInserts < 1 || reports.drainDeletes < 1)
      return violation(
        `write in a reload's drain`,
        `the drain write was not observed: ${reports.drainInserts} inserts, ${reports.drainDeletes} deletes`,
        `throwing change subscriber`,
      )
  }
  if (expected.reached.has(`an observer reattaches during a reload's drain`)) {
    if (reports.drainDances < 1)
      return violation(
        `an observer reattaches during a reload's drain`,
        `the detach dance was not observed: ${reports.drainDances} dances`,
        `pooled view over a failed source`,
      )
  }
  // The declared state's events, observed: a direct dance must have counted
  // its markers - every live registration's insert of the ready listener's
  // row (and the replacement's seed), and one delete, the surviving
  // registration's alone.
  if (
    expected.reached.has(
      `two registrations of one callback share a reload's drain`,
    )
  ) {
    const direct = trace.find(
      (entry) => entry.checkpoint === `direct drain deliveries`,
    )?.value as Record<string, Record<string, number>> | undefined
    const wrong = differs(
      `direct drain deliveries`,
      `a queued delivery belongs to the registration that queued it`,
      direct,
      expected.direct,
    )
    if (wrong) return wrong
  }
  if (expected.reached.has(`a queued write does not follow its view's end`)) {
    if (reports.drainClosings < 1)
      return violation(
        `a queued write does not follow its view's end`,
        `the cleanup dance was not observed: ${reports.drainClosings} closings`,
        `pooled view over a failed source`,
      )
  }
  if (
    expected.reached.has(
      `reload reconciliation delivers to a throwing subscriber`,
    ) &&
    reports.reconcileBatches < 1
  )
    return violation(
      `reload reconciliation delivers to a throwing subscriber`,
      `no reconciliation batch reached the throwing subscriber`,
      `throwing change subscriber`,
    )
  // Each plain reload's reconciliation, judged exactly: the first batch
  // its window delivered, against the value difference between the view's
  // held rows and its group's rows. A row whose value did not change
  // delivers no change; a reload that reconciles no changes delivers no
  // batch (decision by Kyle Mathews, GitHub KyleAMathews, 2026-12-18,
  // #2607).
  const reconcileBatches = trace.find(
    (entry) => entry.checkpoint === `reload reconciliation batches`,
  )?.value as Array<0 | 1> | undefined
  if (!reconcileBatches)
    return violation(
      `reload reconciliation batches`,
      `the driver recorded no plain reload windows`,
      `a reload's reconciliation delivers the value difference`,
    )
  const wrongBatches = differs(
    `reload reconciliation batches`,
    `a reload's reconciliation delivers the value difference between the rows the view held and its group's rows`,
    reconcileBatches,
    expected.reconcile,
  )
  if (wrongBatches) return wrongBatches
  if (reports.calls !== reports.reports)
    return violation(
      `app change listener reports`,
      `the throwing change subscriber received ${reports.calls} batches and was reported uncaught ${reports.reports} times`,
      `throwing change subscriber`,
    )
  for (const { checkpoint, peers } of expected.checkpoints) {
    const seen = trace.find((entry) => entry.checkpoint === checkpoint)
      ?.value as Array<Seen> | undefined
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
const LATE = `a view created after another view's reload`
const FROZEN = `views created while loading keep their rows through a failure`
const DELETE_HELD = `a row a view holds is deleted, then the view reloads`
const WRITE_ON_READY = `a ready listener writes during a reload`
const DRAIN_WRITE = `a change listener writes during a reload's drain`
const DRAIN_DETACH = `a subscriber reattaches during a reload's drain`
const DRAIN_SHARED = `two registrations of one callback share a reload's drain`
const DRAIN_CLEANUP = `a queued write does not follow its view's end`
const DELETE_ON_READY = `a ready listener deletes a row the reload brings in`
const CLEANUP_HELD = `a cleanup ends a view that holds rows`
const UNCHANGED = `a held view reloads unchanged rows`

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
    `src/query/pooled-live-query.ts#PooledLiveQuery.reloadPublicCollection`,
    `src/query/pooled-live-query.ts#PooledLiveQuery.subscribeChanges`,
  ],
  law: {
    statement: `For every history over an eager source whose first load fails, a pooled view created while its source has not loaded again shows status error and no rows until its own Collection reloads, and one created while the source loaded keeps the rows it showed at the failure and takes no later write until then; a view reloaded, or created after a reload, shows status ready and the source rows its query selects through later writes; at every checkpoint each view shows the same status and rows as the live-query Collection created and reloaded with it; and a plain reload's reconciliation delivers the value difference between the rows the view held and its group's rows - a row whose value did not change delivers no change, and a reload that reconciles no changes delivers no change batch.`,
    authority: `packages/db/src/query/live/ARCHITECTURE.md law 16 (a live query created after its source failed shows its status with no rows); docs/guides/error-handling.md ("call reload() to load again"); docs/guides/live-queries.md, pooling ("Results are the same with or without pooling."). Decisions by Kyle Mathews (GitHub KyleAMathews), 2026-12-15: a pooled view created over a failed source holds no rows only until its source loads again through a reload (decision 13), and a sync run's writes after its own fail() apply before readiness too (decision 17), and a live query at error, pooled or not, keeps the rows it held and takes no later write (decision 18). Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-18: a reload's reconciliation is the value difference between the held rows and the group's rows, as a Collection's own row values are (sameRowValue), so an unchanged row delivers no change (#2607).`,
    limits: `One eager source of up to four rows on two teams whose first run fails, at once or after it loaded; up to three peers; no crash, unmount or residual conjunct; a reload only through a peer's own Collection, never through the source alone; health is judged only by whether each root shows an error, not at a cleanup; a throwing app listener on status changes, and on a view's own row changes; the reconciliation's batch presence is judged for plain reloads only - a write variant's ready listener queues its row behind the reconciliation, which a first-batch observation could not tell apart.`,
  },
  histories: {
    arbitrary: failureHistory,
    states,
    runs: 40,
    fixedSeeds: [2541],
    constructed: [
      {
        name: DELETE_HELD,
        enters: [
          `held row deleted, then reloaded`,
          `reload reconciliation delivers to a throwing subscriber`,
        ],
        build: (generated): FailureHistory => ({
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
        name: DRAIN_WRITE,
        enters: [`write in a reload's drain`],
        build: (generated): FailureHistory => ({
          start: `loading`,
          peers: [`a`, ...generated.peers.slice(1)],
          mounted: 1,
          steps: [
            { kind: `insert`, team: `a` } as Step,
            { kind: `fail` } as Step,
            { kind: `delete`, at: 0 } as Step,
            { kind: `reload-drain-write`, peer: 0 } as Step,
            ...generated.steps,
          ].slice(0, 8),
        }),
      },
      {
        name: DRAIN_DETACH,
        enters: [
          `an observer reattaches during a reload's drain`,
          `reload reconciliation delivers to a throwing subscriber`,
        ],
        build: (generated): FailureHistory => ({
          start: `fails`,
          peers: [`a`, ...generated.peers.slice(1)],
          mounted: 1,
          steps: [
            { kind: `insert`, team: `a` } as Step,
            { kind: `reload-drain-detach`, peer: 0 } as Step,
            ...generated.steps,
          ].slice(0, 8),
        }),
      },
      {
        name: `${DRAIN_SHARED}: the retired registration re-registers`,
        enters: [
          `two registrations of one callback share a reload's drain`,
          `reload reconciliation delivers to a throwing subscriber`,
        ],
        build: (generated): FailureHistory => ({
          start: `fails`,
          peers: [`a`, ...generated.peers.slice(1)],
          mounted: 1,
          steps: [
            { kind: `insert`, team: `a` } as Step,
            {
              kind: `reload-drain-shared`,
              peer: 0,
              resubscribe: true,
            } as Step,
            ...generated.steps,
          ].slice(0, 8),
        }),
      },
      {
        name: `${DRAIN_SHARED}: the survivor keeps its delivery`,
        enters: [
          `two registrations of one callback share a reload's drain`,
          `reload reconciliation delivers to a throwing subscriber`,
        ],
        build: (generated): FailureHistory => ({
          start: `fails`,
          peers: [`a`, ...generated.peers.slice(1)],
          mounted: 1,
          steps: [
            { kind: `insert`, team: `a` } as Step,
            {
              kind: `reload-drain-shared`,
              peer: 0,
              resubscribe: false,
            } as Step,
            ...generated.steps,
          ].slice(0, 8),
        }),
      },
      {
        name: DRAIN_CLEANUP,
        enters: [
          `a queued write does not follow its view's end`,
          `reload reconciliation delivers to a throwing subscriber`,
        ],
        build: (generated): FailureHistory => ({
          start: `fails`,
          peers: [`a`, ...generated.peers.slice(1)],
          mounted: 1,
          steps: [
            { kind: `insert`, team: `a` } as Step,
            { kind: `reload-drain-cleanup`, peer: 0 } as Step,
          ],
        }),
      },
      {
        name: WRITE_ON_READY,
        enters: [`write in a reload's ready notification`],
        build: (generated): FailureHistory => ({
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
        name: UNCHANGED,
        enters: [`a held view reloads unchanged rows`],
        build: (generated): FailureHistory => ({
          start: `loading`,
          peers: [`a`, ...generated.peers.slice(1)],
          mounted: 1,
          steps: [
            { kind: `insert`, team: `a` } as Step,
            { kind: `fail` } as Step,
            { kind: `reload`, peer: 0 } as Step,
            ...generated.steps,
          ].slice(0, 8),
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
  reached: (_plan, _trace, expected) => [...expected.reached],
  driver: runFailure,
  check: checkFailure,
  calibrations: [
    {
      // A dropped uncaught report must fail the throwing-subscriber count
      // comparison (issue #2602).
      name: `a dropped uncaught report fails the throwing-subscriber count`,
      law: `throwing change subscriber`,
      corrupt: (trace) =>
        trace.some(
          (entry) => entry.checkpoint === `app change listener reports`,
        )
          ? trace.map((entry) => {
              if (entry.checkpoint !== `app change listener reports`)
                return entry
              const value = entry.value as { calls: number; reports: number }
              return {
                ...entry,
                value: { ...value, reports: Math.max(0, value.calls - 1) },
              }
            })
          : undefined,
    },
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
      // A reattached subscriber that lost a row to its retired attachment's
      // queued delete folds to fewer rows than the view shows.
      name: `a reattached subscriber keeps every row the view shows`,
      law: `pooled view over a failed source`,
      history: { constructed: DRAIN_DETACH },
      corrupt: corruptAt<Array<Seen>>(`step 1 pooled`, (value) =>
        value.map((entry) =>
          entry.peer === 0
            ? {
                ...entry,
                granular: {
                  ...entry.granular,
                  rows: entry.granular.rows.slice(1),
                },
              }
            : entry,
        ),
      ),
    },
    {
      // A guard keyed on the callback's identity delivers the retired
      // registration's queued delete to its replacement (two marker deletes)
      // or drops the survivor's (none); the count comparison must reject
      // both.
      name: `a retired registration's queued delete reaches no replacement`,
      law: `a queued delivery belongs to the registration that queued it`,
      history: {
        constructed: `${DRAIN_SHARED}: the retired registration re-registers`,
      },
      corrupt: (trace) =>
        trace.some((entry) => entry.checkpoint === `direct drain deliveries`)
          ? trace.map((entry) => {
              if (entry.checkpoint !== `direct drain deliveries`) return entry
              const value = entry.value as Record<
                string,
                Record<string, number>
              >
              return {
                ...entry,
                value: Object.fromEntries(
                  Object.entries(value).map(([peerName, counts]) => [
                    peerName,
                    Object.fromEntries(
                      Object.entries(counts).map(([key, count]) => [
                        key,
                        key.startsWith(`delete:`) ? count + 1 : count,
                      ]),
                    ),
                  ]),
                ),
              }
            })
          : undefined,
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
      name: `a held view follows the source's status after another view's reload`,
      law: `pooled view over a failed source`,
      history: { constructed: RELOADED },
      corrupt: corruptAt<Array<Seen>>(
        `step 1`,
        editPeer(1, (pooled) => ({ ...pooled, status: `ready` })),
      ),
    },
  ],
  timeout: oracleRuns(60_000),
})
