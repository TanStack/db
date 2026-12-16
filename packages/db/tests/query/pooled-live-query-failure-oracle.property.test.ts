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
 * loaded again, and which peers are held. The driver records each peer's
 * pooled observer snapshot and its live-query Collection's rows and status
 * after each step settles. The check compares the pooled view with the model
 * and with the live-query Collection.
 *
 * Limits: one eager source of up to four rows on two teams whose first run
 * fails, at once or after it loaded; up to three peers; no crash, cleanup, unmount or residual conjunct;
 * a reload only through a peer's own Collection, never the source's alone;
 * health is not judged.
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

// ---------------------------------------------------------------------------
// History grammar
// ---------------------------------------------------------------------------
//
// A history names how the source starts (its first run fails at once, or it
// loads and a `fail` step fails it later), the teams of the peers, how many
// mount at once, and the steps: a write, the failure, a peer mounted later,
// or a reload of a peer's own Collection. `resolve` drops a failure of a
// source that is not loading, a mount of a mounted peer, and a reload of an
// unmounted peer or while the source still loads.

const TEAMS = [`a`, `b`] as const
type Team = (typeof TEAMS)[number]
type Step =
  | { kind: `insert`; team: Team }
  | { kind: `update`; at: number; team: Team }
  | { kind: `fail` }
  | { kind: `mount`; peer: number }
  | { kind: `reload`; peer: number }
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
      fc.record({ kind: fc.constant(`fail` as const) }),
      fc.record({ kind: fc.constant(`mount` as const), peer }),
      fc.record({ kind: fc.constant(`reload` as const), peer }),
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
// - A held peer shows `error`; any other shows `loading` while the source
//   loads and `ready` after, with the rows whose team is its literal.

type Row = { id: string; team: Team }
type PlanStep =
  | { kind: `insert` | `update`; row: Row }
  | { kind: `fail` }
  | { kind: `mount`; peer: number }
  | { kind: `reload`; peer: number }
type FailurePlan = {
  history: FailureHistory
  mounted: Array<number>
  steps: Array<PlanStep>
}
type PeerOwed = { peer: number; status: string; rows: Array<string> }
type FailureState =
  | `view created before its source failed`
  | `view at error keeps its rows through a write`
  | `view created over a failed source`
  | `held view takes no write`
  | `view reloaded after its source failed`
  | `held view beside a reloaded one`
  | `view created after a reload`
const states: ReadonlyArray<FailureState> = [
  `view created before its source failed`,
  `view at error keeps its rows through a write`,
  `view created over a failed source`,
  `held view takes no write`,
  `view reloaded after its source failed`,
  `held view beside a reloaded one`,
  `view created after a reload`,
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
  const rows: Array<Row> = []
  let phase: `loading` | `error` | `ready` =
    history.start === `fails` ? `error` : `loading`
  // Each mounted peer's held rows, or undefined while it follows the source.
  const held = new Map<number, Array<string> | undefined>()
  const selection = (index: number) =>
    rows
      .filter((row) => row.team === history.peers[index])
      .map(rowValue)
      .sort()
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
    peers: [...held.entries()].map(([index, rowsHeld]) => ({
      peer: index,
      status:
        rowsHeld !== undefined
          ? `error`
          : phase === `loading`
            ? `loading`
            : `ready`,
      rows: rowsHeld ?? selection(index),
    })),
  })
  const checkpoints = [owed(`mount`)]
  const steps: Array<PlanStep> = []
  for (const raw of history.steps) {
    let planned: PlanStep | undefined
    if (raw.kind === `insert`) {
      const row = { id: `r${rows.length}`, team: raw.team }
      rows.push(row)
      planned = { kind: `insert`, row }
    } else if (raw.kind === `update`) {
      const target = rows[raw.at]
      if (target) {
        const row = { id: target.id, team: raw.team }
        rows[raw.at] = row
        planned = { kind: `update`, row }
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
    } else if (held.has(raw.peer) && phase !== `loading`) {
      if (held.get(raw.peer) !== undefined)
        reached.add(`view reloaded after its source failed`)
      phase = `ready`
      held.set(raw.peer, undefined)
      planned = raw
    }
    if (!planned) continue
    const values = [...held.values()].map((value) => value !== undefined)
    if (
      (planned.kind === `insert` || planned.kind === `update`) &&
      values.some(Boolean)
    ) {
      reached.add(`held view takes no write`)
      if ([...held.values()].some((value) => value && value.length > 0))
        reached.add(`view at error keeps its rows through a write`)
    }
    if (values.includes(true) && values.includes(false))
      reached.add(`held view beside a reloaded one`)
    checkpoints.push(owed(`step ${steps.length}`))
    steps.push(planned)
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
// Each peer gets a pooled view, observed in wholesale mode as the adapters
// observe it, and the live-query Collection for its query, both created at
// once. A reload calls the view's public Collection's `reload()` and then the
// live-query Collection's, each of which reloads the source. Each checkpoint
// records the view's snapshot and the live-query Collection's rows and
// status, as sorted row values.

type Seen = {
  peer: number
  pooled: { status: unknown; rows: Array<string> }
  unpooled: { status: unknown; rows: Array<string> }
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

async function runFailure(
  plan: FailurePlan,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const source = makeControlledSource<Row>(
    createCollection,
    `pooled-failure-${serial++}`,
    { rows: [], start: plan.history.start, syncMode: `eager` },
  )
  const peers = new Map<
    number,
    {
      view: ReturnType<typeof createPooledLiveQuery>
      reference: ReturnType<typeof createLiveQueryCollection>
      observer: ReturnType<typeof createLiveQueryObserver<any, any>>
    }
  >()
  await withOracleCleanup(async () => {
    const query = (literal: Team) => (q: any) =>
      q
        .from({ r: source.collection })
        .where(({ r }: any) => eq(r.team, literal))
    const mount = (index: number) => {
      const literal = plan.history.peers[index]!
      const view = createPooledLiveQuery(query(literal)(new Query()))!
      const observer = createLiveQueryObserver(view as any, {
        mode: `wholesale`,
      })
      observer.subscribe(() => {})
      const reference = createLiveQueryCollection({
        query: query(literal),
        startSync: true,
      })
      reference.subscribeChanges(() => {})
      peers.set(index, { view, reference, observer })
    }
    const record = async (checkpoint: string) => {
      await settle()
      observe(
        checkpoint,
        [...peers.entries()].map(([index, { reference, observer }]): Seen => {
          const snapshot = observer.getSnapshot()
          return {
            peer: index,
            pooled: {
              status: snapshot.status,
              rows: seenRows(snapshot.data as Array<unknown>),
            },
            unpooled: {
              status: reference.status,
              rows: seenRows(reference.toArray),
            },
          }
        }),
      )
    }
    plan.mounted.forEach(mount)
    await record(`mount`)
    for (const [index, step] of plan.steps.entries()) {
      if (step.kind === `fail`) source.fail(new Error(`first load failed`))
      else if (step.kind === `mount`) mount(step.peer)
      else if (step.kind === `reload`) {
        const { view, reference } = peers.get(step.peer)!
        await getPublicCollection(view)!.reload()
        await reference.reload()
      } else if (step.kind === `insert`) source.insert(step.row)
      else source.update(step.row)
      await record(`step ${index}`)
    }
  }, [
    () => peers.forEach(({ observer }) => observer.dispose()),
    () => source.collection.cleanup({ dependents: true }),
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
// show the model's status and rows, and the view the same as the Collection.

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
    const seen = trace.find((entry) => entry.checkpoint === checkpoint)
      ?.value as Array<Seen> | undefined
    if (!seen)
      return violation(
        checkpoint,
        `the driver recorded no "${checkpoint}"`,
        law,
      )
    for (const owed of peers) {
      const peerSeen = seen.find((entry) => entry.peer === owed.peer)
      const wrong =
        differs(
          checkpoint,
          law,
          peerSeen?.unpooled,
          { status: owed.status, rows: owed.rows },
          `peer ${owed.peer}'s live-query Collection does not show the status and rows its query owes`,
        ) ??
        differs(
          checkpoint,
          law,
          peerSeen?.pooled,
          { status: owed.status, rows: owed.rows },
          `peer ${owed.peer}'s pooled view does not show the status and rows its query owes`,
        ) ??
        differs(
          checkpoint,
          law,
          peerSeen?.pooled,
          peerSeen?.unpooled,
          `peer ${owed.peer}'s pooled view differs from its live-query Collection`,
        )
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
    `src/query/pooled-live-query.ts#PooledLiveQuery.reload`,
    `src/query/pooled-live-query.ts#PooledLiveQuery.subscribeChanges`,
  ],
  law: {
    statement: `For every history over an eager source whose first load fails, a pooled view created while its source has not loaded again shows status error and no rows until its own Collection reloads, and one created while the source loaded keeps the rows it showed at the failure and takes no later write until then; a view reloaded, or created after a reload, shows status ready and the source rows its query selects through later writes; and at every checkpoint each view shows the same status and rows as the live-query Collection created and reloaded with it.`,
    authority: `packages/db/src/query/live/ARCHITECTURE.md law 16 (a live query created after its source failed shows its status with no rows); docs/guides/error-handling.md ("call reload() to load again"); docs/guides/live-queries.md, pooling ("Results are the same with or without pooling."). Decisions by Kyle Mathews (GitHub KyleAMathews), 2026-12-15: a pooled view created over a failed source holds no rows only until its source loads again through a reload (decision 13), and a sync run's writes after its own fail() apply before readiness too (decision 17), and a live query at error, pooled or not, keeps the rows it held and takes no later write (decision 18).`,
    limits: `One eager source of up to four rows on two teams whose first run fails, at once or after it loaded; up to three peers; no crash, cleanup, unmount or residual conjunct; a reload only through a peer's own Collection, never through the source alone; health is not judged.`,
  },
  histories: {
    arbitrary: failureHistory,
    states,
    runs: 40,
    fixedSeeds: [2541],
    constructed: [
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
