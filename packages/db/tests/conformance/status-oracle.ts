/**
 * This oracle owns the status promise every framework binding makes for one
 * live query: its `status`, the eight flags beside it, its rows, and its
 * health tree, read from the hook at its synchronous read after mount, at the
 * read a parameter change allows, and once the framework and core settle.
 * Each framework's conformance oracle file registers it with that
 * framework's driver and owns that framework's hook.
 *
 * ```ts
 * bind((q) => q.from({ items: loadingSource }))   // → status 'loading', with the rows delivered so far
 * bind((q) => q.from({ items: onDemandSource })) // → status 'ready' once its request settles, while the source still loads
 * bind(query); source.fail(error)                 // → 'error' before readiness; after it, 'ready' with the error on the source's node
 * bind(() => null)                                // → status 'disabled', isEnabled false, isReady true; data, state, collection undefined
 * bind(query); source.reportError(error)          // → isSyncError true; the source's node lists the failure, oldest first
 * ```
 *
 * Why is a binding's status more than its Collection's status? A live query
 * takes its sources' worst status only until it is ready, and an on-demand
 * source's own readiness never gates it, so a binding that mirrors its source
 * shows `error` for a stream that stopped after the data was on screen, and
 * one that waits for `markReady` never shows a settled on-demand query.
 *
 * Three parts decide the observations. The source phase is the source
 * Collection's lifecycle: loading, ready, error after a failed first load,
 * crashed, or cleaned up. The readiness latch is set once the query's eager
 * source is ready or its on-demand request has settled; after it only a crash
 * changes the status. The problem is what the source's node shows: a
 * `failureReason` listing the reported failures, or an `error`.
 *
 * - Lifecycle: at every read, `status` is `disabled` for a disabled input, the
 *   source phase for a supplied source Collection, and for a live query
 *   `crashed` once its source crashes, else `ready` once latched, else its
 *   source's `error`, else `loading`; a cleaned-up supplied Collection reads
 *   `cleaned-up`.
 * - Flags: at every read, each flag is its row of the Status table for the
 *   `status` read with it, `isSyncError` is `ready` with a health tree that
 *   has errors, and `isEnabled` is every status but `disabled`.
 * - Rows: at every read, `data` and `state` hold the rows the source delivered
 *   that the query selects, while loading, once ready, and after a failure or
 *   a crash; none for a live query created after its source failed, and none
 *   once cleaned up; `data`, `state` and `collection` are `undefined` while
 *   disabled.
 * - Health: at every settled read, the source's node shows the problem the
 *   sync adapter reported, with the exact values it reported, and the tree
 *   keeps its identity until its content changes; a report the sync contract
 *   forbids throws.
 *
 * The authority is docs/guides/error-handling.md (the Status table, "Two rules
 * make status predictable", the health tree and the sync adapter calls),
 * packages/db/src/query/live/ARCHITECTURE.md laws 10, 16 and 17, the
 * error-surface rules (R6, tree identity), the live-queries guide's disabled
 * list and `startSync` row, and decisions by Kyle Mathews (GitHub
 * KyleAMathews): `isEnabled` is a field of every adapter (2026-12-10); every
 * read shows the true status, a disabled query's `data` and `state` are
 * `undefined` in every adapter, a disabled query's `collection` is `undefined`
 * too, the rows a source delivered stay at `error` and `crashed` for the
 * bindings that held them, and a live query created after its source failed
 * shows its status with no rows, since nothing reloads the source
 * (2026-12-14).
 *
 * The model reads only the history: the source's start, its rows, the input,
 * and each step. It predicts the status, the rows and the health at every
 * read, and whether each report throws. The driver plays the source through
 * `makeControlledSource`, mounts the input through the framework's driver,
 * reads the hook synchronously after mount, then flushes and reads it again
 * after mount and after every step; a parameter change is also read at the
 * driver's `setParam` observation cut. It records each field as the hook
 * gave it, the health tree's object identity against the previous settled
 * read, and every cause by which value it is.
 *
 * Limits: one source of up to four rows on two teams, and one binding that
 * selects team `a`; an on-demand source starts loading and is marked ready
 * only after its request settles, and a reactive input reads an eager source.
 * Health is judged at settled reads only, and not after a supplied Collection
 * is cleaned up; the root node's `error` is judged only once the query is
 * ready. A driver whose `errorSurface` is `throw` throws when `data` is read at
 * `error` or `crashed`, and only then. Suspense, pooling and DbClient preloads stay with
 * their owners; when a replaced Collection retires belongs to the binding
 * retention oracle.
 */
import fc from 'fast-check'
import {
  DbClient,
  collectionOptions,
  createCollection,
  liveQueryCollectionOptions,
} from '@tanstack/db'
import { oracleRuns } from '../oracle-config'
import { differs, oracleProperty, pass, violation } from '../oracle-property'
import { rethrowOracleFailure } from '../oracle-assertion-adapter'
import { ScenarioLifetime } from './scenario-lifetime'
import { corruptAt } from './trace-edits'
import { selectedRowKeys } from './result-laws'
import type { Calibration, Observation, Verdict } from '../oracle-property'
import type {
  ControllableHandle,
  ControlledSourceHandle,
  LiveQueryDriver,
  LiveQueryHandle,
  QueryBuild,
} from './contract'
import type { Collection } from '@tanstack/db'

// ---------------------------------------------------------------------------
// History grammar
// ---------------------------------------------------------------------------
//
// A history names one source, one input that binds it, and the steps after
// mount. The source starts ready, loading, failed or crashed, eagerly or on
// demand, with rows on two teams. The input is a query callback or config
// (a list or `findOne`), a reactive input that a `toggle` enables or
// disables, an explicitly disabled input, the source Collection itself, or a
// live-query Collection built over the source in one of the four ways an app
// builds one. A step writes a row, marks the source ready, settles its
// on-demand request, fails or crashes it, reports a sync problem or its
// recovery, toggles the reactive input, or cleans up a supplied Collection.
// `resolve` drops a step the source's phase does not allow, so every resolved
// history is legal.

const TEAMS = [`a`, `b`] as const
type Team = (typeof TEAMS)[number]
type StatusRow = { id: string; team: Team }
type Start = `ready` | `loading` | `fails` | `crashes`
type Built =
  | `createLiveQueryCollection`
  | `liveQueryCollectionOptions`
  | `replaced utils`
  | `DbClient`
type Input =
  | { form: `callback` | `config`; findOne: boolean }
  | { form: `reactive`; enabled: boolean }
  | { form: `disabled` }
  | { form: `supplied source` }
  | { form: `supplied live query`; built: Built; startSync: boolean }
/** A reported failure: one of three values, by index. */
type ReportIndex = 0 | 1 | 2
type Step =
  | { kind: `insert`; team: Team }
  | { kind: `update`; at: number; team: Team }
  | { kind: `delete`; at: number }
  | { kind: `markReady` }
  | { kind: `settle` }
  | { kind: `fail` }
  | { kind: `crash` }
  | { kind: `reportError`; error: ReportIndex }
  | { kind: `reportHealthy`; error: ReportIndex | null }
  | { kind: `toggle` }
  | { kind: `cleanup` }
type StatusHistory = {
  source: { syncMode: `eager` | `on-demand`; start: Start; rows: Array<Team> }
  input: Input
  steps: Array<Step>
}

const MAX_ROWS = 4
const MAX_STEPS = 12
const team = fc.constantFrom(...TEAMS)
const reportIndex = fc.constantFrom<ReportIndex>(0, 1, 2)
const input: fc.Arbitrary<Input> = fc.oneof(
  fc.record({
    form: fc.constantFrom(`callback` as const, `config` as const),
    findOne: fc.boolean(),
  }),
  fc.record({ form: fc.constant(`reactive` as const), enabled: fc.boolean() }),
  fc.record({ form: fc.constant(`disabled` as const) }),
  fc.record({ form: fc.constant(`supplied source` as const) }),
  fc.record({
    form: fc.constant(`supplied live query` as const),
    built: fc.constantFrom<Built>(
      `createLiveQueryCollection`,
      `liveQueryCollectionOptions`,
      `replaced utils`,
      `DbClient`,
    ),
    startSync: fc.boolean(),
  }),
)
const step: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ kind: fc.constant(`insert` as const), team }),
  fc.record({
    kind: fc.constant(`update` as const),
    at: fc.nat({ max: MAX_ROWS }),
    team,
  }),
  fc.record({
    kind: fc.constant(`delete` as const),
    at: fc.nat({ max: MAX_ROWS }),
  }),
  fc.record({ kind: fc.constant(`markReady` as const) }),
  fc.record({ kind: fc.constant(`settle` as const) }),
  fc.record({ kind: fc.constant(`fail` as const) }),
  fc.record({ kind: fc.constant(`crash` as const) }),
  fc.record({ kind: fc.constant(`reportError` as const), error: reportIndex }),
  fc.record({
    kind: fc.constant(`reportHealthy` as const),
    error: fc.option(reportIndex, { nil: null }),
  }),
  fc.record({ kind: fc.constant(`toggle` as const) }),
  fc.record({ kind: fc.constant(`cleanup` as const) }),
)
const statusHistory: fc.Arbitrary<StatusHistory> = fc.record({
  source: fc.record({
    syncMode: fc.constantFrom(`eager` as const, `on-demand` as const),
    start: fc.constantFrom<Start>(`ready`, `loading`, `fails`, `crashes`),
    rows: fc.array(team, { maxLength: MAX_ROWS }),
  }),
  input,
  steps: fc.array(step, { maxLength: MAX_STEPS }),
})

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------
//
// The model replays the history over a plain source state: its phase, its
// rows, whether it was ever ready, whether its sync run stopped, whether an
// on-demand request is pending, and the problem its node shows; and over the
// binding: whether it is enabled, whether it is cleaned up, and its readiness
// latch. `resolve` and the model are one pass, because legality depends on
// the phase: a write needs a loading or ready source whose run did not stop
// before readiness, `markReady` a loading one, `settle` a pending request,
// `fail` a run that has not stopped, a crash an active source, a toggle a
// reactive input, and a cleanup a supplied Collection, after which nothing
// follows. Each rule cites its source:
//
// - A live query takes its source's worst status (`crashed` over `error` over
//   `loading`) until its initial-query readiness; after it only `crashed`
//   propagates (law 16; error-handling "Two rules make status predictable").
// - Initial readiness needs the eager source ready, or the on-demand request
//   settled; an on-demand source's own readiness does not gate it (law 10).
// - `fail()` before Collection readiness is status `error`; after it, the
//   node's `error`, and every later report throws; a crash is `crashed` from
//   any active status, and calls after it do nothing (law 16; the sync
//   adapter table).
// - `reportError(e)` adds its failure unless `e` is listed; `reportHealthy()`
//   clears them; `reportHealthy(e)` removes `e`'s failure; reports throw
//   before the first ready (the sync adapter table).
// - A subscriber starts a live query (live-queries guide, `startSync`), so a
//   supplied live query is started by the settled read; at the synchronous
//   read after mount it may still be `idle`.
// - The rows a source delivered stay at `error` and `crashed` (decision
//   2026-12-14); cleanup discards them (law 16).
// - The tree keeps its identity while its content is unchanged (error-surface
//   R6): its content is the statuses and the problem.

type Phase = `loading` | `ready` | `error` | `crashed` | `cleaned-up`
type Label = `report 0` | `report 1` | `report 2` | `fail` | `crash` | `startup`
type Problem = { field: `failureReason` | `error`; causes: Array<Label> }
const MESSAGES: Record<Label, string> = {
  'report 0': `report 0`,
  'report 1': `report 1`,
  'report 2': `report 2`,
  fail: `sync stopped`,
  crash: `storage broke`,
  startup: `conformance: failed at startup`,
}

/** A step after `resolve`: a write carries its row. */
type PlanStep =
  | { kind: `insert` | `update` | `delete`; row: StatusRow }
  | Exclude<Step, { kind: `insert` | `update` | `delete` }>
type StatusPlan = {
  history: StatusHistory
  syncMode: `eager` | `on-demand`
  start: Start
  initial: Array<StatusRow>
  steps: Array<PlanStep>
}

type RowsOwed =
  | { kind: `undefined` }
  | { kind: `list`; rows: Array<string> }
  | { kind: `one of`; rows: Array<string> }
type HealthOwed = {
  rootError: `null` | `any`
  hasErrors: boolean
  node: { status: Phase; failureReason: Problem | null; error: Problem | null }
  /** Whether the tree must be the same object as at the previous settled read. */
  same: boolean | null
}
type Owed = {
  checkpoint: string
  /** Every status the read may show, in order of preference. */
  status: Array<string>
  rows: RowsOwed
  health?: HealthOwed | `undefined`
  /** For a report step: whether it throws. */
  throws?: boolean
}
type StatusExpected = {
  startup: { returned: boolean }
  checkpoints: Array<Owed>
  reached: Set<StatusState>
}

const states = [
  `rows before readiness`,
  `ready with no rows`,
  `on-demand query ready before its source`,
  `findOne over an on-demand source`,
  `failed first load`,
  `failed first load of a supplied source`,
  `failed at startup`,
  `crashed at startup`,
  `crash before readiness`,
  `crash after readiness`,
  `rows held at a failure`,
  `failure after readiness`,
  `on-demand source fails after the query is ready`,
  `rows after a failure`,
  `failure reason`,
  `failure reasons listed`,
  `listed failure reported again`,
  `one failure cleared`,
  `unlisted failure cleared`,
  `failure reasons cleared`,
  `nothing to clear`,
  `report before readiness throws`,
  `report after failure throws`,
  `report after a crash`,
  `disabled input`,
  `enabled after disabled`,
  `disabled after enabled`,
  `live query created after its source failed`,
  `supplied source`,
  `supplied live query not started`,
  `live query built by liveQueryCollectionOptions`,
  `live query with replaced utils`,
  `live query built by DbClient`,
  `cleaned-up supplied Collection`,
] as const
type StatusState = (typeof states)[number]

const rowId = (index: number) => `r${String(index).padStart(2, `0`)}`
const canonical = (fields: Record<string, unknown>) =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(fields).sort(([left], [right]) => (left < right ? -1 : 1)),
    ),
  )
const rowValue = (row: StatusRow) => canonical({ id: row.id, team: row.team })

const isLiveQuery = (input: Input) =>
  input.form === `callback` ||
  input.form === `config` ||
  input.form === `reactive` ||
  input.form === `supplied live query`
const isSupplied = (input: Input) =>
  input.form === `supplied source` || input.form === `supplied live query`

function replay(history: StatusHistory): {
  plan: StatusPlan
  expected: StatusExpected
} {
  const { input: bound } = history
  // An on-demand source starts loading and binds a non-reactive live query,
  // the domain the laws state (see the limits); other histories read it eager.
  const syncMode =
    history.source.syncMode === `on-demand` &&
    (bound.form === `callback` ||
      bound.form === `config` ||
      bound.form === `supplied live query`)
      ? `on-demand`
      : `eager`
  const start =
    syncMode === `on-demand` && history.source.start === `ready`
      ? `loading`
      : history.source.start
  const reached = new Set<StatusState>()
  const initial = history.source.rows.map((rowTeam, index) => ({
    id: rowId(index),
    team: rowTeam,
  }))
  let next = initial.length

  // Source state.
  let phase: Phase =
    start === `fails`
      ? `error`
      : start === `crashes`
        ? `crashed`
        : start === `ready`
          ? `ready`
          : `loading`
  let rows: Array<StatusRow> =
    start === `fails` || start === `crashes` ? [] : [...initial]
  let everReady = start === `ready`
  let stopped = start === `fails`
  let problem: Problem | null =
    start === `fails` || start === `crashes`
      ? { field: `error`, causes: [`startup`] }
      : null
  // Binding state.
  let enabled =
    bound.form !== `disabled` && (bound.form !== `reactive` || bound.enabled)
  let cleanedUp = false
  // A live-query Collection created while its source is at `error` or
  // `crashed` receives none of the rows the source still holds: nothing
  // reloads the source for it (decision 2026-12-14; error-handling: an
  // `error` "clears only through reload()").
  let createdAfterFailure = false
  let pending = syncMode === `on-demand` && enabled
  // Set inside `relatch`, so it is declared boolean, not narrowed to false.
  let latch = false as boolean
  const relatch = () => {
    if (!isLiveQuery(bound) || !enabled) return
    if (
      syncMode === `eager` ? phase === `ready` : !pending && phase === `loading`
    )
      latch = true
  }
  relatch()

  if (start === `fails`) reached.add(`failed at startup`)
  if (start === `crashes`) reached.add(`crashed at startup`)
  if (bound.form === `disabled`) reached.add(`disabled input`)
  if (bound.form === `reactive` && !bound.enabled) reached.add(`disabled input`)
  if (bound.form === `supplied source`) reached.add(`supplied source`)
  if (bound.form === `supplied live query`) {
    if (bound.built === `createLiveQueryCollection` && !bound.startSync)
      reached.add(`supplied live query not started`)
    if (bound.built === `liveQueryCollectionOptions`)
      reached.add(`live query built by liveQueryCollectionOptions`)
    if (bound.built === `replaced utils`)
      reached.add(`live query with replaced utils`)
    if (bound.built === `DbClient`) reached.add(`live query built by DbClient`)
  }

  const status = (): string => {
    if (!enabled) return `disabled`
    if (cleanedUp) return `cleaned-up`
    if (!isLiveQuery(bound)) return phase
    if (phase === `crashed`) return `crashed`
    if (latch) return `ready`
    return phase === `error` ? `error` : `loading`
  }
  const findOne =
    (bound.form === `callback` || bound.form === `config`) && bound.findOne
  if (syncMode === `on-demand` && findOne)
    reached.add(`findOne over an on-demand source`)
  const rowsOwed = (): RowsOwed => {
    if (!enabled) return { kind: `undefined` }
    const selected = cleanedUp
      ? []
      : createdAfterFailure
        ? []
        : (isLiveQuery(bound) ? rows.filter((row) => row.team === `a`) : rows)
            .map(rowValue)
            .sort()
    return { kind: findOne ? `one of` : `list`, rows: selected }
  }
  let previousKey: string | null = null
  const healthOwed = (): HealthOwed | `undefined` | undefined => {
    if (!enabled) {
      previousKey = null
      return `undefined`
    }
    if (cleanedUp) return undefined
    const current = status()
    const key = JSON.stringify([current, phase, problem])
    const same = previousKey === null ? null : previousKey === key
    previousKey = key
    return {
      // A crash propagates to the query; every other problem after
      // readiness stays on the node that owns it (law 16).
      rootError:
        isLiveQuery(bound) && latch && phase !== `crashed` ? `null` : `any`,
      hasErrors: problem !== null,
      node: {
        status: phase,
        failureReason: problem?.field === `failureReason` ? problem : null,
        error: problem?.field === `error` ? problem : null,
      },
      same,
    }
  }
  const owedAt = (checkpoint: string, settled: boolean): Owed => {
    const current = status()
    // Before the hook subscribes, a supplied live query that was not started
    // may still be idle (live-queries guide, `startSync`).
    const idleAllowed =
      !settled &&
      bound.form === `supplied live query` &&
      !(bound.built === `createLiveQueryCollection` && bound.startSync)
    const owed: Owed = {
      checkpoint,
      status: idleAllowed ? [current, `idle`] : [current],
      rows: rowsOwed(),
    }
    if (settled) {
      const health = healthOwed()
      if (health !== undefined) owed.health = health
    }
    return owed
  }
  const noteRows = () => {
    const current = status()
    const owed = rowsOwed()
    if (
      current === `loading` &&
      owed.kind !== `undefined` &&
      owed.rows.length > 0
    )
      reached.add(`rows before readiness`)
    if (
      current === `ready` &&
      owed.kind !== `undefined` &&
      owed.rows.length === 0
    )
      reached.add(`ready with no rows`)
    if (
      (current === `error` || current === `crashed`) &&
      owed.kind !== `undefined` &&
      owed.rows.length > 0
    )
      reached.add(`rows held at a failure`)
  }

  const checkpoints: Array<Owed> = [
    owedAt(`mount read`, false),
    owedAt(`mount`, true),
  ]
  noteRows()
  const steps: Array<PlanStep> = []
  for (const raw of history.steps) {
    if (cleanedUp || steps.length >= MAX_STEPS) break
    const index = steps.length
    const active = phase === `loading` || phase === `ready`
    let throws: boolean | undefined
    let planned: PlanStep | undefined
    switch (raw.kind) {
      case `insert`:
      case `update`:
      case `delete`: {
        if (!active) break
        if (raw.kind === `insert`) {
          const row = { id: rowId(next++), team: raw.team }
          rows = [...rows, row]
          planned = { kind: `insert`, row }
        } else {
          const target = rows[raw.at]
          if (!target) break
          if (raw.kind === `delete`) {
            rows = rows.filter((row) => row.id !== target.id)
            planned = { kind: `delete`, row: target }
          } else {
            const row = { id: target.id, team: raw.team }
            rows = rows.map((existing) =>
              existing.id === row.id ? row : existing,
            )
            planned = { kind: `update`, row }
          }
        }
        if (stopped) reached.add(`rows after a failure`)
        break
      }
      case `markReady`:
        if (phase !== `loading` || stopped || pending) break
        phase = `ready`
        everReady = true
        planned = raw
        break
      case `settle`:
        if (!pending || !active) break
        pending = false
        planned = raw
        if (phase === `loading` && isLiveQuery(bound) && enabled)
          reached.add(`on-demand query ready before its source`)
        break
      case `fail`:
        if (!active || stopped) break
        stopped = true
        problem = { field: `error`, causes: [`fail`] }
        if (phase === `loading`) {
          phase = `error`
          if (latch)
            reached.add(`on-demand source fails after the query is ready`)
          else
            reached.add(
              bound.form === `supplied source`
                ? `failed first load of a supplied source`
                : `failed first load`,
            )
        } else reached.add(`failure after readiness`)
        planned = raw
        break
      case `crash`:
        if (phase !== `loading` && phase !== `ready` && phase !== `error`) break
        reached.add(
          latch || phase === `ready`
            ? `crash after readiness`
            : `crash before readiness`,
        )
        phase = `crashed`
        problem = { field: `error`, causes: [`crash`] }
        planned = raw
        break
      case `reportError`:
      case `reportHealthy`: {
        // A source that crashed at startup never handed its sync run the
        // report calls, so nothing can report.
        if (start === `crashes`) break
        planned = raw
        if (phase === `crashed`) {
          reached.add(`report after a crash`)
          throws = false
          break
        }
        if (!everReady || stopped) {
          reached.add(
            stopped && everReady
              ? `report after failure throws`
              : `report before readiness throws`,
          )
          throws = true
          break
        }
        throws = false
        const listed = problem?.field === `failureReason` ? problem.causes : []
        if (raw.kind === `reportError`) {
          const label: Label = `report ${raw.error}`
          if (listed.includes(label))
            reached.add(`listed failure reported again`)
          else {
            problem = { field: `failureReason`, causes: [...listed, label] }
            reached.add(
              listed.length > 0 ? `failure reasons listed` : `failure reason`,
            )
          }
        } else if (raw.error === null) {
          reached.add(
            listed.length > 0 ? `failure reasons cleared` : `nothing to clear`,
          )
          problem = null
        } else {
          const label: Label = `report ${raw.error}`
          if (!listed.includes(label)) reached.add(`unlisted failure cleared`)
          else {
            reached.add(`one failure cleared`)
            const left = listed.filter((cause) => cause !== label)
            problem =
              left.length > 0 ? { field: `failureReason`, causes: left } : null
          }
        }
        break
      }
      case `toggle`:
        if (bound.form !== `reactive`) break
        enabled = !enabled
        reached.add(
          enabled ? `enabled after disabled` : `disabled after enabled`,
        )
        // A new live-query Collection starts its own latch, and holds no
        // rows when its source has already failed.
        latch = false
        createdAfterFailure =
          enabled && (phase === `error` || phase === `crashed`)
        if (createdAfterFailure)
          reached.add(`live query created after its source failed`)
        relatch()
        planned = raw
        break
      case `cleanup`:
        if (!isSupplied(bound)) break
        cleanedUp = true
        if (bound.form === `supplied source`) phase = `cleaned-up`
        reached.add(`cleaned-up supplied Collection`)
        planned = raw
        break
    }
    if (!planned) continue
    relatch()
    steps.push(planned)
    if (planned.kind === `toggle`)
      checkpoints.push(owedAt(`step ${index} read`, false))
    const owed = owedAt(`step ${index}`, true)
    if (throws !== undefined) owed.throws = throws
    checkpoints.push(owed)
    noteRows()
  }
  return {
    plan: { history, syncMode, start, initial, steps },
    expected: {
      startup: { returned: start !== `crashes` },
      checkpoints,
      reached,
    },
  }
}

// `resolve` keeps the legal steps; the model replays the plan's history
// again, so the expectation depends only on the history.
const resolveStatus = (history: StatusHistory): StatusPlan =>
  replay(history).plan
const statusModel = (plan: StatusPlan): StatusExpected =>
  replay(plan.history).expected

// ---------------------------------------------------------------------------
// Production driver
// ---------------------------------------------------------------------------
//
// The driver records what the hook gives, without repairing it: `status` and
// every flag from `statusSurface()`, the rows as canonical selected values
// (sorted, so order is free), the keyed `state` entries, and at a settled read
// the health tree: the root's `error` and `hasErrors`, the source node's
// status and problem with each failure's message and cause by which value it
// is, and whether the tree is the object the previous settled read saw.

type RowsSeen =
  | {
      data:
        `undefined` | `not a row list` | Array<string> | { one: string | null }
      state: `undefined` | `not a map` | Array<string>
      collection: `undefined` | `null` | `a Collection` | `another value`
    }
  | { threw: string }
type ProblemSeen = {
  message: string
  cause: string
  failures: Array<{ message: string; cause: string }>
} | null
type HealthSeen =
  | `undefined`
  | {
      rootError: string | null
      hasErrors: unknown
      node:
        | {
            kind: unknown
            status: unknown
            failureReason: ProblemSeen
            error: ProblemSeen
          }
        | `missing`
      same: boolean
    }
type ReadSeen = {
  status: unknown
  flags: Record<(typeof FLAGS)[number], unknown>
  /** `hasErrors` of the tree read with the flags, for the `isSyncError` row. */
  hasErrors: unknown
  rows: RowsSeen
  health?: HealthSeen
  report?: { threw: boolean }
}

const FLAGS = [
  `isEnabled`,
  `isLoading`,
  `isReady`,
  `isIdle`,
  `isLoadingError`,
  `isCrashed`,
  `isCleanedUp`,
  `isSyncError`,
] as const

const seenValue = (row: unknown) =>
  typeof row === `object` && row !== null
    ? canonical(
        Object.fromEntries(
          selectedRowKeys(row).map((key) => [
            String(key),
            (row as Record<PropertyKey, unknown>)[key],
          ]),
        ),
      )
    : `not a row: ${String(row)}`
const hasEntries = (
  state: unknown,
): state is { entries: () => Iterable<readonly [unknown, unknown]> } =>
  typeof (state as { entries?: unknown } | null)?.entries === `function`

function rowsOf(handle: LiveQueryHandle, findOne: boolean): RowsSeen {
  let read: { data: unknown; state: unknown; collection: unknown }
  try {
    read = handle.rows()
  } catch (error) {
    rethrowOracleFailure(error)
    return { threw: error instanceof Error ? error.message : String(error) }
  }
  const { data, state, collection } = read
  return {
    collection:
      collection === undefined
        ? `undefined`
        : collection === null
          ? `null`
          : typeof collection === `object`
            ? `a Collection`
            : `another value`,
    data:
      data === undefined
        ? `undefined`
        : findOne && !Array.isArray(data)
          ? { one: data === null ? null : seenValue(data) }
          : Array.isArray(data)
            ? data.map(seenValue).sort()
            : `not a row list`,
    state:
      state === undefined
        ? `undefined`
        : hasEntries(state)
          ? [...state.entries()]
              .map(([key, row]) => `${String(key)}=${seenValue(row)}`)
              .sort()
          : `not a map`,
  }
}

type AnyCollection = Collection<any, any, any>
type BuiltLiveQuery = {
  collection: AnyCollection
  release: () => Promise<void>
}
let builtSequence = 0
function buildLiveQuery(
  driver: LiveQueryDriver,
  built: Built,
  startSync: boolean,
  query: QueryBuild,
): BuiltLiveQuery {
  if (built === `createLiveQueryCollection`) {
    const { collection } = driver.makePrecreated(query, { startSync })
    return { collection, release: () => collection.cleanup() }
  }
  const id = `conformance-status-${built.replace(/\W+/g, `-`)}-${builtSequence++}`
  if (built === `DbClient`) {
    const client = new DbClient()
    return {
      collection: client.collection(
        collectionOptions(id, () => liveQueryCollectionOptions({ id, query })),
      ) as AnyCollection,
      release: () => client.cleanup(),
    }
  }
  const options = liveQueryCollectionOptions({ id, query })
  const collection = createCollection(
    built === `replaced utils`
      ? { ...options, utils: { replaced: () => true } }
      : options,
  ) as AnyCollection
  return { collection, release: () => collection.cleanup() }
}

function statusDriver(driver: LiveQueryDriver) {
  return async (
    plan: StatusPlan,
    observe: (checkpoint: string, value: unknown) => void,
  ) => {
    const lifetime = new ScenarioLifetime()
    await lifetime.run(async () => {
      try {
        const { history } = plan
        const bound = history.input
        const source: ControlledSourceHandle<StatusRow> =
          driver.makeControlledSource<StatusRow>({
            rows: plan.initial,
            start: plan.start,
            syncMode: plan.syncMode,
          })
        // Released in order once the history ends: the binding, a built
        // live query, then the source.
        let unmount: () => void = () => {}
        let release: () => Promise<void> = async () => {}
        lifetime.defer(() => unmount())
        lifetime.defer(() => release())
        lifetime.defer(() => source.collection.cleanup({ dependents: true }))
        observe(`startup`, {
          returned: source.startup.returned,
          ...(!source.startup.returned && {
            sameError: source.startup.error === source.startupError,
          }),
        })
        const reports = [0, 1, 2].map((index) => new Error(`report ${index}`))
        const failure = new Error(MESSAGES.fail)
        const crash = new Error(MESSAGES.crash)
        const labels = new Map<unknown, Label>([
          [reports[0], `report 0`],
          [reports[1], `report 1`],
          [reports[2], `report 2`],
          [failure, `fail`],
          [crash, `crash`],
          [source.startupError, `startup`],
        ])
        const labelOf = (cause: unknown) => labels.get(cause) ?? `another value`
        const findOne =
          (bound.form === `callback` || bound.form === `config`) &&
          bound.findOne
        const query: QueryBuild = (q) => {
          const selected = q
            .from({ items: source.collection })
            .where(({ items }: { items: StatusRow }) =>
              driver.ops.eq(items.team, `a`),
            )
            .select(({ items }: { items: StatusRow }) => ({
              id: items.id,
              team: items.team,
            }))
          return findOne ? selected.findOne() : selected
        }
        let supplied: AnyCollection | undefined
        let handle: LiveQueryHandle
        switch (bound.form) {
          case `callback`:
            handle = driver.mount(query)
            break
          case `config`:
            handle = driver.mountConfig(query)
            break
          case `reactive`:
            handle = driver.mountControllable<boolean>(
              (q, on) => (on ? query(q) : null),
              bound.enabled,
            )
            break
          case `disabled`:
            handle = driver.mountDisabled()
            break
          case `supplied source`:
            supplied = source.collection
            handle = driver.mountCollection(source.collection)
            break
          case `supplied live query`: {
            const built = buildLiveQuery(
              driver,
              bound.built,
              bound.startSync,
              query,
            )
            release = built.release
            supplied = built.collection
            handle = driver.mountCollection(built.collection)
            break
          }
        }
        unmount = () => handle.unmount()
        let enabledNow = bound.form === `reactive` && bound.enabled

        let previousTree: unknown = undefined
        const healthOf = (tree: unknown): HealthSeen => {
          if (tree === undefined) {
            previousTree = undefined
            return `undefined`
          }
          const root = tree as {
            error?: { message: string } | null
            hasErrors?: unknown
            sources?: Array<unknown>
          }
          type NodeShape = {
            alias?: string
            kind?: unknown
            status?: unknown
            failureReason?: ProblemShape | null
            error?: ProblemShape | null
          }
          type ProblemShape = {
            message: string
            cause: unknown
            errors: Array<{ message: string; cause: unknown }>
          }
          const node = (
            bound.form === `supplied source`
              ? tree
              : (root.sources ?? []).find(
                  (candidate) => (candidate as NodeShape).alias === `items`,
                )
          ) as NodeShape | undefined
          const problemOf = (
            info: ProblemShape | null | undefined,
          ): ProblemSeen =>
            info
              ? {
                  message: info.message,
                  cause: labelOf(info.cause),
                  failures: info.errors.map((failed) => ({
                    message: failed.message,
                    cause: labelOf(failed.cause),
                  })),
                }
              : null
          const seen: HealthSeen = {
            rootError: root.error?.message ?? null,
            hasErrors: root.hasErrors,
            node: node
              ? {
                  kind: node.kind,
                  status: node.status,
                  failureReason: problemOf(node.failureReason),
                  error: problemOf(node.error),
                }
              : `missing`,
            same: tree === previousTree,
          }
          previousTree = tree
          return seen
        }
        const read = (settled: boolean): ReadSeen => {
          const surface = handle.statusSurface()
          return {
            status: surface.status,
            flags: Object.fromEntries(
              FLAGS.map((flag) => [flag, surface[flag]]),
            ) as ReadSeen[`flags`],
            hasErrors: (surface.health as { hasErrors?: unknown } | undefined)
              ?.hasErrors,
            rows: rowsOf(handle, findOne),
            ...(settled && { health: healthOf(surface.health) }),
          }
        }

        observe(`mount read`, read(false))
        await handle.flush()
        observe(`mount`, read(true))
        for (const [index, planned] of plan.steps.entries()) {
          let report: { threw: boolean } | undefined
          switch (planned.kind) {
            case `insert`:
              source.insert(planned.row)
              break
            case `update`:
              source.update(planned.row)
              break
            case `delete`:
              source.remove(planned.row)
              break
            case `markReady`:
              source.markReady()
              break
            case `settle`:
              source.settle()
              break
            case `fail`:
              source.fail(failure)
              break
            case `crash`:
              await source.crash(crash)
              break
            case `reportError`:
            case `reportHealthy`:
              try {
                if (planned.kind === `reportError`)
                  source.reportError(reports[planned.error])
                else if (planned.error === null) source.reportHealthy()
                else source.reportHealthy(reports[planned.error])
                report = { threw: false }
              } catch {
                report = { threw: true }
              }
              break
            case `toggle`:
              enabledNow = !enabledNow
              await (handle as ControllableHandle<boolean>).setParam(
                enabledNow,
                () => observe(`step ${index} read`, read(false)),
              )
              break
            case `cleanup`:
              await supplied!.cleanup()
              break
          }
          await handle.flush()
          observe(`step ${index}`, { ...read(true), ...(report && { report }) })
        }
      } catch (error) {
        rethrowOracleFailure(error)
        observe(`production error`, {
          name: error instanceof Error ? error.name : typeof error,
          message: error instanceof Error ? error.message : String(error),
        })
      }
    })
  }
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------
//
// `walk` visits every read the model owes, in order, and hands each recorded
// one to the law's judge, so the first wrong observation is the one reported.
// A read the driver never recorded is a production error when production
// threw, and a missing observation otherwise.

const observed = (trace: ReadonlyArray<Observation>, checkpoint: string) =>
  trace.find((entry) => entry.checkpoint === checkpoint)?.value

function walk(
  law: string,
  trace: ReadonlyArray<Observation>,
  expected: StatusExpected,
  judge: (seen: ReadSeen, owed: Owed) => Verdict | undefined,
): Verdict {
  const thrown = observed(trace, `production error`) as
    { name: string; message: string } | undefined
  for (const owed of expected.checkpoints) {
    const seen = observed(trace, owed.checkpoint) as ReadSeen | undefined
    if (!seen)
      return violation(
        owed.checkpoint,
        thrown
          ? `production threw ${thrown.name}: ${thrown.message}`
          : `the driver recorded no "${owed.checkpoint}"`,
        law,
      )
    const wrong = judge(seen, owed)
    if (wrong) return wrong
  }
  return thrown
    ? violation(
        `production error`,
        `production threw ${thrown.name}: ${thrown.message}`,
        law,
      )
    : pass
}

// Lifecycle compares the startup outcome, then the status at every read.
function checkLifecycle(
  _plan: StatusPlan,
  trace: ReadonlyArray<Observation>,
  expected: StatusExpected,
): Verdict {
  const law = `lifecycle`
  const startup = observed(trace, `startup`) as
    { returned: boolean; sameError?: boolean } | undefined
  const wrongStartup = differs(
    `startup`,
    law,
    startup,
    expected.startup.returned
      ? { returned: true }
      : { returned: false, sameError: true },
    `the source's startup did not return or throw as its start owes`,
  )
  if (wrongStartup) return wrongStartup
  return walk(law, trace, expected, (seen, owed) =>
    owed.status.includes(seen.status as string)
      ? undefined
      : differs(
          owed.checkpoint,
          law,
          seen.status,
          owed.status[0],
          `the binding shows the wrong status`,
        ),
  )
}

// Flags judge each read against the Status table for the status read with
// them: they are a function of `status` and `hasErrors`, not of the model.
const flagsFor = (status: unknown, hasErrors: unknown) => ({
  isEnabled: status !== `disabled`,
  isLoading: status === `loading`,
  isReady: status === `ready` || status === `disabled`,
  isIdle: status === `idle`,
  isLoadingError: status === `error`,
  isCrashed: status === `crashed`,
  isCleanedUp: status === `cleaned-up`,
  isSyncError: status === `ready` && hasErrors === true,
})
function checkFlags(
  _plan: StatusPlan,
  trace: ReadonlyArray<Observation>,
  expected: StatusExpected,
): Verdict {
  const law = `flags`
  return walk(law, trace, expected, (seen, owed) =>
    differs(
      owed.checkpoint,
      law,
      seen.flags,
      flagsFor(seen.status, seen.hasErrors),
      `a flag disagrees with the status it was read with`,
    ),
  )
}

// Rows compare `data` and `state` with the selected rows the source holds.
// A `findOne` result is any one selected row, and its `state` holds that row.
function checkRows(errorSurface: LiveQueryDriver[`errorSurface`]) {
  return (
    _plan: StatusPlan,
    trace: ReadonlyArray<Observation>,
    expected: StatusExpected,
  ): Verdict => {
    const law = `rows`
    return walk(law, trace, expected, (seen, owed) => {
      const rows = seen.rows
      // A driver whose errorSurface is `throw` reads a failed result through
      // an error boundary: reading it at `error` or `crashed` throws, and
      // every other read returns.
      const boundary =
        errorSurface === `throw` &&
        (owed.status[0] === `error` || owed.status[0] === `crashed`)
      if (`threw` in rows)
        return boundary
          ? undefined
          : violation(
              owed.checkpoint,
              `reading the rows threw: ${rows.threw}`,
              law,
            )
      if (boundary)
        return violation(
          owed.checkpoint,
          `reading a failed result returned instead of throwing for its error boundary`,
          law,
        )
      const owedRows = owed.rows
      // A supplied live query that the binding has not started yet holds
      // no rows at the read before the binding settles.
      if (
        seen.status === `idle` &&
        owed.status.includes(`idle`) &&
        owedRows.kind !== `undefined`
      )
        return differs(
          owed.checkpoint,
          law,
          rows,
          owedRows.kind === `list`
            ? { data: [], state: [], collection: `a Collection` }
            : { data: `undefined`, state: [], collection: `a Collection` },
          `a live query that has not started shows rows`,
        )
      if (owedRows.kind === `undefined`)
        return differs(
          owed.checkpoint,
          law,
          rows,
          { data: `undefined`, state: `undefined`, collection: `undefined` },
          `a disabled binding's data, state and collection are not undefined`,
        )
      const entries = (values: ReadonlyArray<string>) =>
        values
          .map(
            (value) => `${(JSON.parse(value) as { id: string }).id}=${value}`,
          )
          .sort()
      if (owedRows.kind === `list`)
        return differs(
          owed.checkpoint,
          law,
          rows,
          {
            data: owedRows.rows,
            state: entries(owedRows.rows),
            collection: `a Collection`,
          },
          `the binding's rows are not the selected rows its source holds`,
        )
      const one =
        typeof rows.data === `object` && !Array.isArray(rows.data)
          ? rows.data.one
          : `not one row`
      const chosen = owedRows.rows.includes(one as string)
        ? (one as string)
        : owedRows.rows[0]
      return differs(
        owed.checkpoint,
        law,
        rows,
        chosen === undefined
          ? { data: `undefined`, state: [], collection: `a Collection` }
          : {
              data: { one: chosen },
              state: entries([chosen]),
              collection: `a Collection`,
            },
        `a findOne binding's row is not one row its query selects`,
      )
    })
  }
}

// Health compares each settled read's tree with the owed problem, then each
// report's outcome.
function problemSeenOf(problem: Problem | null): ProblemSeen {
  if (!problem) return null
  const last = problem.causes.at(-1)!
  return {
    message: MESSAGES[last],
    cause: last,
    failures: problem.causes.map((cause) => ({
      message: MESSAGES[cause],
      cause,
    })),
  }
}
function checkHealth(
  _plan: StatusPlan,
  trace: ReadonlyArray<Observation>,
  expected: StatusExpected,
): Verdict {
  const law = `health`
  return walk(law, trace, expected, (seen, owed) => {
    if (owed.throws !== undefined) {
      const wrong = differs(
        owed.checkpoint,
        law,
        seen.report,
        { threw: owed.throws },
        owed.throws
          ? `a report the sync contract forbids returned`
          : `a report the sync contract allows threw`,
      )
      if (wrong) return wrong
    }
    if (owed.health === undefined) return undefined
    if (owed.health === `undefined`)
      return differs(
        owed.checkpoint,
        law,
        seen.health,
        `undefined`,
        `a disabled binding has a health tree`,
      )
    const health = seen.health
    if (health === undefined || health === `undefined`)
      return violation(owed.checkpoint, `the binding has no health tree`, law)
    const node = owed.health.node
    return differs(
      owed.checkpoint,
      law,
      {
        ...(owed.health.rootError === `null` && {
          rootError: health.rootError,
        }),
        hasErrors: health.hasErrors,
        node: health.node,
        ...(owed.health.same !== null && { same: health.same }),
      },
      {
        ...(owed.health.rootError === `null` && { rootError: null }),
        hasErrors: owed.health.hasErrors,
        node: {
          kind: `source`,
          status: node.status,
          failureReason: problemSeenOf(node.failureReason),
          error: problemSeenOf(node.error),
        },
        ...(owed.health.same !== null && { same: owed.health.same }),
      },
      owed.health.same === null
        ? `the source's node does not show the reported problem`
        : `the health tree differs from the reported problem, or its identity does not follow its content`,
    )
  })
}

// ---------------------------------------------------------------------------
// Histories
// ---------------------------------------------------------------------------
//
// Each constructed history enters its states with a fixed source, input and
// first steps, then keeps the generated steps after them, so the campaign
// still varies what follows.

const splice = (
  generated: StatusHistory,
  head: StatusHistory,
): StatusHistory => ({
  source: head.source,
  input: head.input,
  steps: [...head.steps, ...generated.steps].slice(0, MAX_STEPS),
})
const query: Input = { form: `callback`, findOne: false }
const ROWS_BEFORE_READINESS = `rows arrive before readiness`
const READY_EMPTY = `ready with no selected rows`
const ON_DEMAND = `an on-demand query settles before its source`
const FAILED_HOLDING_ROWS = `a first load fails after rows arrive, then crashes`
const SUPPLIED_FAILS = `a supplied source fails its first load`
const CRASH_LOADING = `a query's source crashes while loading`
const REPORTS = `sync reports after readiness, then fail`
const REPORT_BEFORE_READY = `a report before readiness, then a crash after it`
const STARTUP_FAILS = `a supplied source fails at startup`
const STARTUP_CRASHES = `a query's source crashes at startup`
const TOGGLES = `a reactive input enabled and disabled`
const EXPLICIT_DISABLED = `an explicitly disabled input`
const LATE_AFTER_CRASH = `a reactive input enabled again after its source crashed`
const LATE_AFTER_FAILURE = `a reactive input enabled again after a failed first load`
const builtHistory = (built: Built, startSync: boolean): StatusHistory => ({
  source: { syncMode: `eager`, start: `ready`, rows: [`a`, `b`] },
  input: { form: `supplied live query`, built, startSync },
  steps: [
    { kind: `reportError`, error: 0 },
    { kind: `reportHealthy`, error: null },
    { kind: `fail` },
    { kind: `insert`, team: `a` },
    { kind: `cleanup` },
  ],
})
const BUILT = {
  createLiveQueryCollection: `a live query created without starting, then cleaned up`,
  liveQueryCollectionOptions: `a live query built by liveQueryCollectionOptions`,
  'replaced utils': `a live query built with replaced utils`,
  DbClient: `a live query built by DbClient`,
} as const satisfies Record<Built, string>

const constructed = [
  {
    name: ROWS_BEFORE_READINESS,
    enters: [`rows before readiness`],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `eager`, start: `loading`, rows: [`a`] },
        input: query,
        steps: [{ kind: `insert`, team: `a` }, { kind: `markReady` }],
      }),
  },
  {
    name: READY_EMPTY,
    enters: [`ready with no rows`],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `eager`, start: `loading`, rows: [`b`] },
        input: { form: `config`, findOne: false },
        steps: [{ kind: `markReady` }],
      }),
  },
  {
    name: ON_DEMAND,
    enters: [
      `on-demand query ready before its source`,
      `findOne over an on-demand source`,
      `on-demand source fails after the query is ready`,
    ],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `on-demand`, start: `loading`, rows: [] },
        input: { form: `callback`, findOne: true },
        steps: [
          { kind: `insert`, team: `a` },
          { kind: `settle` },
          { kind: `update`, at: 0, team: `a` },
          { kind: `fail` },
        ],
      }),
  },
  {
    name: FAILED_HOLDING_ROWS,
    enters: [
      `failed first load`,
      `rows held at a failure`,
      `crash before readiness`,
      `report before readiness throws`,
    ],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `eager`, start: `loading`, rows: [`a`, `b`] },
        input: { form: `config`, findOne: false },
        steps: [
          { kind: `fail` },
          { kind: `reportError`, error: 0 },
          { kind: `crash` },
        ],
      }),
  },
  {
    name: SUPPLIED_FAILS,
    enters: [
      `supplied source`,
      `failed first load of a supplied source`,
      `cleaned-up supplied Collection`,
    ],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `eager`, start: `loading`, rows: [`a`] },
        input: { form: `supplied source` },
        steps: [
          { kind: `insert`, team: `b` },
          { kind: `fail` },
          { kind: `cleanup` },
        ],
      }),
  },
  {
    name: CRASH_LOADING,
    enters: [`crash before readiness`, `rows held at a failure`],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `eager`, start: `loading`, rows: [`a`] },
        input: query,
        steps: [{ kind: `crash` }],
      }),
  },
  {
    name: REPORTS,
    enters: [
      `failure reason`,
      `failure reasons listed`,
      `listed failure reported again`,
      `one failure cleared`,
      `unlisted failure cleared`,
      `failure reasons cleared`,
      `nothing to clear`,
      `failure after readiness`,
      `rows after a failure`,
      `report after failure throws`,
    ],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `eager`, start: `ready`, rows: [`a`, `b`] },
        input: query,
        steps: [
          { kind: `reportError`, error: 0 },
          { kind: `reportError`, error: 1 },
          { kind: `reportError`, error: 0 },
          { kind: `reportHealthy`, error: 1 },
          { kind: `reportHealthy`, error: 2 },
          { kind: `reportHealthy`, error: null },
          { kind: `reportHealthy`, error: null },
          { kind: `fail` },
          { kind: `insert`, team: `a` },
          { kind: `reportError`, error: 2 },
        ],
      }),
  },
  {
    name: REPORT_BEFORE_READY,
    enters: [
      `report before readiness throws`,
      `crash after readiness`,
      `report after a crash`,
    ],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `eager`, start: `loading`, rows: [`a`] },
        input: query,
        steps: [
          { kind: `reportError`, error: 0 },
          { kind: `markReady` },
          { kind: `crash` },
          { kind: `reportError`, error: 1 },
        ],
      }),
  },
  {
    name: STARTUP_FAILS,
    enters: [`failed at startup`, `supplied source`],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `eager`, start: `fails`, rows: [] },
        input: { form: `supplied source` },
        steps: [],
      }),
  },
  {
    name: STARTUP_CRASHES,
    enters: [`crashed at startup`],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `eager`, start: `crashes`, rows: [] },
        input: query,
        steps: [],
      }),
  },
  {
    name: TOGGLES,
    enters: [
      `disabled input`,
      `enabled after disabled`,
      `disabled after enabled`,
    ],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `eager`, start: `ready`, rows: [`a`, `b`] },
        input: { form: `reactive`, enabled: false },
        steps: [
          { kind: `toggle` },
          { kind: `insert`, team: `a` },
          { kind: `toggle` },
          { kind: `toggle` },
        ],
      }),
  },
  {
    name: LATE_AFTER_CRASH,
    enters: [
      `live query created after its source failed`,
      `crash after readiness`,
    ],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `eager`, start: `ready`, rows: [`a`, `b`] },
        input: { form: `reactive`, enabled: true },
        steps: [{ kind: `toggle` }, { kind: `crash` }, { kind: `toggle` }],
      }),
  },
  {
    name: LATE_AFTER_FAILURE,
    enters: [`live query created after its source failed`, `failed first load`],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `eager`, start: `loading`, rows: [`a`] },
        input: { form: `reactive`, enabled: true },
        steps: [{ kind: `toggle` }, { kind: `fail` }, { kind: `toggle` }],
      }),
  },
  {
    name: EXPLICIT_DISABLED,
    enters: [`disabled input`],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `eager`, start: `ready`, rows: [`a`] },
        input: { form: `disabled` },
        steps: [],
      }),
  },
  {
    name: BUILT.createLiveQueryCollection,
    enters: [
      `supplied live query not started`,
      `cleaned-up supplied Collection`,
    ],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, builtHistory(`createLiveQueryCollection`, false)),
  },
  {
    name: BUILT.liveQueryCollectionOptions,
    enters: [`live query built by liveQueryCollectionOptions`],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, builtHistory(`liveQueryCollectionOptions`, false)),
  },
  {
    name: BUILT[`replaced utils`],
    enters: [`live query with replaced utils`],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, builtHistory(`replaced utils`, false)),
  },
  {
    name: BUILT.DbClient,
    enters: [`live query built by DbClient`],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, builtHistory(`DbClient`, false)),
  },
] satisfies Array<{
  name: string
  enters: Array<StatusState>
  build: (generated: StatusHistory) => StatusHistory
}>

const statusHistories = {
  arbitrary: statusHistory,
  states,
  runs: 25,
  // One base per constructed history: each one fixes the states it enters,
  // and the random campaign varies the steps after them.
  bases: 1,
  fixedSeeds: [2541],
  constructed,
}

// ---------------------------------------------------------------------------
// Calibrations
// ---------------------------------------------------------------------------
//
// Each wrong answer is a plausible wrong binding, applied to a clean trace of
// the history that reaches it.

type Read = ReadSeen
const atRead = (checkpoint: string, edit: (seen: Read) => unknown) =>
  corruptAt<Read>(checkpoint, edit)
const firstWhere =
  (pick: (seen: Read) => boolean, edit: (seen: Read) => unknown) =>
  (trace: ReadonlyArray<Observation>): Array<Observation> | undefined => {
    const target = trace.find(
      (entry) =>
        typeof entry.value === `object` &&
        entry.value !== null &&
        `status` in entry.value &&
        pick(entry.value as Read),
    )
    return target ? atRead(target.checkpoint, edit)(trace) : undefined
  }

const calibrationsFor: Record<
  StatusLaw,
  Array<Calibration<StatusHistory, StatusPlan>>
> = {
  lifecycle: [
    {
      name: `a failure after readiness shows error`,
      law: `lifecycle`,
      history: { constructed: REPORTS },
      corrupt: atRead(`step 7`, (seen) => ({ ...seen, status: `error` })),
    },
    {
      name: `an on-demand query waits for its source's readiness`,
      law: `lifecycle`,
      history: { constructed: ON_DEMAND },
      corrupt: atRead(`step 1`, (seen) => ({ ...seen, status: `loading` })),
    },
    {
      name: `the read before the first effect shows idle`,
      law: `lifecycle`,
      history: { constructed: REPORTS },
      corrupt: atRead(`mount read`, (seen) => ({ ...seen, status: `idle` })),
    },
    {
      name: `an idle input reads as disabled`,
      law: `lifecycle`,
      history: { constructed: BUILT.createLiveQueryCollection },
      corrupt: atRead(`mount read`, (seen) => ({
        ...seen,
        status: `disabled`,
      })),
    },
    {
      name: `a crashing startup returns`,
      law: `lifecycle`,
      history: { constructed: STARTUP_CRASHES },
      corrupt: corruptAt(`startup`, () => ({ returned: true })),
    },
    {
      name: `a cleaned-up Collection keeps its last status`,
      law: `lifecycle`,
      history: { constructed: SUPPLIED_FAILS },
      corrupt: atRead(`step 2`, (seen) => ({ ...seen, status: `error` })),
    },
  ],
  flags: [
    {
      name: `a disabled query is not ready`,
      law: `flags`,
      history: { constructed: EXPLICIT_DISABLED },
      corrupt: atRead(`mount`, (seen) => ({
        ...seen,
        flags: { ...seen.flags, isReady: false },
      })),
    },
    {
      name: `the hook has no isEnabled`,
      law: `flags`,
      history: { constructed: ROWS_BEFORE_READINESS },
      corrupt: atRead(`mount`, (seen) => ({
        ...seen,
        flags: { ...seen.flags, isEnabled: undefined },
      })),
    },
    {
      name: `a cleaned-up Collection is not isCleanedUp`,
      law: `flags`,
      history: { constructed: SUPPLIED_FAILS },
      corrupt: atRead(`step 2`, (seen) => ({
        ...seen,
        flags: { ...seen.flags, isCleanedUp: false },
      })),
    },
    {
      name: `a failed first load is a sync error`,
      law: `flags`,
      history: { constructed: FAILED_HOLDING_ROWS },
      corrupt: atRead(`step 0`, (seen) => ({
        ...seen,
        flags: { ...seen.flags, isSyncError: true },
      })),
    },
  ],
  rows: [
    {
      name: `rows are hidden until ready`,
      law: `rows`,
      history: { constructed: ROWS_BEFORE_READINESS },
      corrupt: atRead(`step 0`, (seen) => ({
        ...seen,
        rows: { data: [], state: [], collection: `a Collection` },
      })),
    },
    {
      name: `a failed first load drops its rows`,
      law: `rows`,
      history: { constructed: FAILED_HOLDING_ROWS },
      corrupt: atRead(`step 0`, (seen) => ({
        ...seen,
        rows: { data: [], state: [], collection: `a Collection` },
      })),
    },
    {
      name: `a disabled query shows empty rows`,
      law: `rows`,
      history: { constructed: EXPLICIT_DISABLED },
      corrupt: atRead(`mount`, (seen) => ({
        ...seen,
        rows: { data: [], state: [], collection: `undefined` },
      })),
    },
    {
      name: `a disabled query exposes a null collection`,
      law: `rows`,
      history: { constructed: EXPLICIT_DISABLED },
      corrupt: atRead(`mount`, (seen) => ({
        ...seen,
        rows: { data: `undefined`, state: `undefined`, collection: `null` },
      })),
    },
    {
      name: `state keeps a row data dropped`,
      law: `rows`,
      history: { constructed: REPORTS },
      corrupt: atRead(`step 8`, (seen) =>
        `threw` in seen.rows || !Array.isArray(seen.rows.state)
          ? seen
          : {
              ...seen,
              rows: {
                ...seen.rows,
                state: [
                  ...seen.rows.state,
                  `r99={"id":"r99","team":"a"}`,
                ].sort(),
              },
            },
      ),
    },
    {
      name: `findOne shows a row its query does not select`,
      law: `rows`,
      history: { constructed: ON_DEMAND },
      corrupt: atRead(`step 1`, (seen) => ({
        ...seen,
        rows: {
          data: { one: `{"id":"r99","team":"b"}` },
          state: [],
          collection: `a Collection`,
        },
      })),
    },
    {
      name: `an enabled read shows the disabled query's rows`,
      law: `rows`,
      history: { constructed: TOGGLES },
      corrupt: atRead(`step 0 read`, (seen) => ({
        ...seen,
        rows: {
          data: `undefined`,
          state: `undefined`,
          collection: `undefined`,
        },
      })),
    },
    {
      name: `a live query created after a crash shows the source's rows`,
      law: `rows`,
      history: { constructed: LATE_AFTER_CRASH },
      corrupt: atRead(`step 2`, (seen) => ({
        ...seen,
        rows: {
          data: [`{"id":"r00","team":"a"}`],
          state: [`r00={"id":"r00","team":"a"}`],
          collection: `a Collection`,
        },
      })),
    },
  ],
  health: [
    {
      name: `the node shows a copy of the reported value`,
      law: `health`,
      history: { constructed: REPORTS },
      corrupt: atRead(`step 0`, (seen) => {
        const health = seen.health as Exclude<HealthSeen, `undefined`>
        const node = health.node as Exclude<
          Exclude<HealthSeen, `undefined`>[`node`],
          `missing`
        >
        return {
          ...seen,
          health: {
            ...health,
            node: {
              ...node,
              failureReason: { ...node.failureReason!, cause: `another value` },
            },
          },
        }
      }),
    },
    {
      name: `failures are listed newest first`,
      law: `health`,
      history: { constructed: REPORTS },
      corrupt: atRead(`step 1`, (seen) => {
        const health = seen.health as Exclude<HealthSeen, `undefined`>
        const node = health.node as Exclude<
          Exclude<HealthSeen, `undefined`>[`node`],
          `missing`
        >
        const reason = node.failureReason!
        return {
          ...seen,
          health: {
            ...health,
            node: {
              ...node,
              failureReason: {
                ...reason,
                failures: [...reason.failures].reverse(),
              },
            },
          },
        }
      }),
    },
    {
      name: `an unchanged tree is a new object`,
      law: `health`,
      history: { constructed: REPORTS },
      corrupt: atRead(`step 2`, (seen) => ({
        ...seen,
        health: { ...(seen.health as object), same: false },
      })),
    },
    {
      name: `a changed tree is the same object`,
      law: `health`,
      history: { constructed: REPORTS },
      corrupt: atRead(`step 1`, (seen) => ({
        ...seen,
        health: { ...(seen.health as object), same: true },
      })),
    },
    {
      name: `a report after fail returns`,
      law: `health`,
      history: { constructed: REPORTS },
      corrupt: atRead(`step 9`, (seen) => ({
        ...seen,
        report: { threw: false },
      })),
    },
    {
      name: `a disabled query has a health tree`,
      law: `health`,
      history: { constructed: EXPLICIT_DISABLED },
      corrupt: firstWhere(
        (seen) => seen.health === `undefined`,
        (seen) => ({
          ...seen,
          health: {
            rootError: null,
            hasErrors: false,
            node: `missing`,
            same: false,
          },
        }),
      ),
    },
  ],
}

// The error surface's calibration depends on the driver: a throw-surface
// read that returns rows at a failure, or a flag-surface read that throws.
function surfaceCalibration(
  errorSurface: LiveQueryDriver[`errorSurface`],
): Calibration<StatusHistory, StatusPlan> {
  return errorSurface === `throw`
    ? {
        name: `a failed result returns its rows to the error boundary`,
        law: `rows`,
        history: { constructed: FAILED_HOLDING_ROWS },
        corrupt: atRead(`step 0`, (seen) => ({
          ...seen,
          rows: {
            data: [`{"id":"r00","team":"a"}`],
            state: [`r00={"id":"r00","team":"a"}`],
            collection: `a Collection`,
          },
        })),
      }
    : {
        name: `reading a failed result throws`,
        law: `rows`,
        history: { constructed: FAILED_HOLDING_ROWS },
        corrupt: atRead(`step 0`, (seen) => ({
          ...seen,
          rows: { threw: `failed` },
        })),
      }
}

// ---------------------------------------------------------------------------
// Laws and registration
// ---------------------------------------------------------------------------

type StatusLaw = `lifecycle` | `flags` | `rows` | `health`
const AUTHORITY = `docs/guides/error-handling.md (Status table; "Two rules make status predictable"; the health tree; the sync adapter calls); packages/db/src/query/live/ARCHITECTURE.md laws 10, 16 and 17; error-surface RULES R6; docs/guides/live-queries.md (disabled list, startSync); decisions by Kyle Mathews (GitHub KyleAMathews): isEnabled is a field of every adapter (2026-12-10); every read shows the true status; a disabled query's data, state and collection are undefined in every adapter; a source's delivered rows stay at error and crashed for the bindings that held them; and a live query created after its source failed shows its status with no rows, since nothing reloads the source (2026-12-14).`
const laws: Record<
  StatusLaw,
  {
    statement: string
    check: (
      errorSurface: LiveQueryDriver[`errorSurface`],
    ) => (
      plan: StatusPlan,
      trace: ReadonlyArray<Observation>,
      expected: StatusExpected,
    ) => Verdict
  }
> = {
  lifecycle: {
    statement: `At every read of a binding, status is disabled for a disabled input; for a supplied source Collection, that Collection's status; and for a live query, crashed once its source crashed, else ready once its eager source was ready or its on-demand request settled, else error when its source failed its first load, else loading; a cleaned-up supplied Collection reads cleaned-up, and a supplied live query that was not started may read idle before the binding settles. A source that crashes at startup throws from startup.`,
    check: () => checkLifecycle,
  },
  flags: {
    statement: `At every read of a binding, isLoading, isReady, isIdle, isLoadingError, isCrashed and isCleanedUp are each true exactly when status is their row of the Status table, isReady is also true while disabled, isSyncError is true exactly when status is ready and the health tree has errors, and isEnabled is true for every status but disabled.`,
    check: () => checkFlags,
  },
  rows: {
    statement: `At every read of a binding, data and state hold the rows its source delivered that its query selects, keyed by row, while loading, once ready, and after a failure or a crash; a findOne binding holds one of them; a live query created after its source failed and a cleaned-up supplied Collection hold none; and a disabled binding's data, state and collection are undefined.`,
    check: (errorSurface) => checkRows(errorSurface),
  },
  health: {
    statement: `At every settled read of an enabled binding, the source's node shows the problem its sync adapter reported, with each reported value: reportError adds its failure unless listed, oldest first; reportHealthy() clears them and reportHealthy(error) removes that failure; fail() and a crash are the node's error; once the query is ready its root error stays null; a disabled binding has no health tree; the tree is the same object until its content changes; and a report before the first ready or after fail() throws.`,
    check: () => checkHealth,
  },
}
const LIMITS = `One source of up to four rows on two teams and one binding that selects team a; an on-demand source starts loading, is marked ready only after its request settles, and binds a non-reactive live query. Health is judged at settled reads, not after a cleanup, and the root error only once the query is ready. A driver whose errorSurface is throw throws when data is read at error or crashed, and only then. Suspense, pooling and DbClient preloads stay with their owners; when a replaced Collection retires belongs to the binding retention oracle.`

export function registerStatusOracle(
  driver: LiveQueryDriver,
  { owns }: { owns: ReadonlyArray<string> },
): void {
  const id = driver.name.replace(/\W+/g, `-`).replace(/-$/, ``)
  for (const law of Object.keys(laws) as Array<StatusLaw>)
    oracleProperty({
      id: `framework.${id}.status.${law}`,
      owns,
      law: {
        statement: laws[law].statement,
        authority: AUTHORITY,
        limits: LIMITS,
      },
      histories: statusHistories,
      resolve: resolveStatus,
      model: statusModel,
      reached: (_plan, _trace, expected) => [...expected.reached],
      driver: statusDriver(driver),
      check: laws[law].check(driver.errorSurface),
      calibrations: [
        ...calibrationsFor[law],
        ...(law === `rows` ? [surfaceCalibration(driver.errorSurface)] : []),
      ],
      timeout: oracleRuns(120_000),
    })
}
