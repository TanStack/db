/**
 * This oracle owns the status promise every framework binding makes for one
 * live query: its `status`, the eight flags beside it, its rows, and its
 * health tree, read from the hook after mount, right after each step and each
 * parameter change, and once the framework and core settle. Each framework's
 * conformance oracle file registers it with that framework's driver and owns
 * that framework's hook.
 *
 * ```ts
 * bind((q) => q.from({ items: loadingSource }))   // → status 'loading', with the rows delivered so far
 * bind((q) => q.from({ items: onDemandSource })) // → status 'ready' once its request settles, while the source still loads
 * bind(query); source.fail(error)                 // → 'error' before readiness; after it, 'ready' with the error on the source's node
 * bind(() => null)                                // → status 'disabled', isEnabled false, isReady true; data, state, collection undefined
 * bind(query); source.reportError(error)          // → isSyncError true; the source's node lists the failure, oldest first
 * ```
 *
 * Why is a binding's status more than its source's status? A live query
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
 *   `cleaned-up`; a `reload()` of the binding's Collection after its source's
 *   run stopped makes it `ready` again. Right after a synchronous step,
 *   before any flush, including one that runs while an input change is
 *   pending, a binding whose fields read synchronously shows its own
 *   Collection's status; every adapter reports a rejected input with the
 *   value its query callback threw, `undefined` included, except that Solid,
 *   whose runtime wraps a thrown value that is not an Error, may report that
 *   wrapper, an Error whose `cause` is exactly the value; and a binding
 *   whose rule keeps the last snapshot shows the status it showed before.
 * - Flags: at every read, each flag is its row of the Status table for the
 *   `status` read with it, `isReady` is also true while disabled,
 *   `isSyncError` is `ready` with a health tree that has errors, and
 *   `isEnabled` is every status but `disabled`.
 * - Rows: at every read, `data` and `state` hold the rows the source delivered
 *   that the query selects, while loading, once ready, after a failure or a
 *   crash, and after a write the adapter still makes after its `fail()`; none
 *   for a live query created after its source failed, pooled or not, until a
 *   `reload()` loads it again, and none once cleaned up; `data`, `state` and
 *   `collection` are `undefined` while disabled. Before a flush they are the
 *   binding's Collection's rows. An input change publishes at least once;
 *   every value it publishes is the state before it, a state after it, or
 *   loading with no rows, and the last is the settled state. A live query at
 *   `error`, pooled or not, keeps the rows it held and takes no later write.
 *   A throw-surface binding (Solid) throws from `data` only at `error` or
 *   `crashed` before it was ever ready, even when it became ready and crashed
 *   in one update.
 * - Health: at every settled read, the source's node shows the problem the
 *   sync adapter reported, with the exact values it reported, and the tree
 *   keeps its identity until its content changes; once the query is ready the
 *   root's `error` stays null; a report the sync contract forbids throws.
 *
 * The authority is docs/guides/error-handling.md (the Status table, "Two rules
 * make status predictable", the health tree and the sync adapter calls),
 * packages/db/src/query/live/ARCHITECTURE.md laws 10, 16 and 17, the
 * error-surface rules (R6, tree identity), the live-queries guide's disabled
 * list, `startSync` row and pooling rule, and the decisions by Kyle Mathews
 * (GitHub KyleAMathews) that `AUTHORITY` lists.
 *
 * The model reads only the history: the source's start, its rows, the input,
 * and each step. It predicts the status, the rows and the health at every
 * read, whether each report throws, and whether a read routes to an error
 * boundary. The driver plays the source through `makeControlledSource`,
 * mounts the input through the framework's driver, reads the hook after
 * mount (inside the framework's setup when the framework runs the binding's
 * first effects before its mount returns, as Solid's root does), runs the first `beforeFlush` steps before the mount flush, then
 * flushes and reads after every step. A parameter change is also read right
 * after the input changes, and its published turns are recorded. A driver
 * whose fields read synchronously also reads the hook and its Collection
 * right after each synchronous step; that read owes the mirror relation, not
 * the model, because when core propagates a change is its scheduling freedom.
 *
 * Limits: one source of up to four rows on two teams, one binding that
 * selects team `a`, a `reload()` only of an eager source whose run stopped,
 * and nothing after a rejected input; `LIMITS` gives the rest.
 */
import fc from 'fast-check'
import {
  DbClient,
  collectionOptions,
  createCollection,
  liveQueryCollectionOptions,
  pooledLiveQueries,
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
// A history names one source, one input that binds it, how many of the first
// steps run before the mount flush, and the steps after mount. The source
// starts ready, loading, failed or crashed, eagerly or on demand, with rows on
// two teams. The input is a query callback or config (a list or `findOne`,
// pooled or not), a reactive input that a `toggle` enables or disables (its
// build returns `null` or `undefined` while disabled), an explicitly disabled
// input, the source Collection itself, or a live-query Collection built over
// the source in one of the four ways an app builds one, started at creation
// or not. A step writes a row, marks the source ready, settles its on-demand
// request, fails or crashes it, marks it ready and crashes it inside one
// framework update (`ready-crash`), reloads the binding's Collection after its
// source's run stopped (`reload`), reports a sync problem or its recovery,
// toggles the reactive input (`toggle-then` also runs the next synchronous
// step after the input changes and before the framework flushes), rejects the
// reactive input with a query callback that throws (`reject`, last; `unread`
// when nothing read the binding before it), or cleans up a supplied
// Collection. `resolve` drops a step the source's phase does not allow, so
// every resolved history is legal.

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
  | { form: `callback` | `config`; findOne: boolean; pooled: boolean }
  | {
      form: `reactive`
      enabled: boolean
      findOne: boolean
      pooled: boolean
      /** What the build returns while disabled. */
      disabledAs: `null` | `undefined`
    }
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
  | { kind: `toggle-then` }
  | { kind: `ready-crash` }
  | { kind: `reload` }
  | { kind: `reject`; unread: boolean; value: Thrown }
  | { kind: `cleanup` }
/** What a rejecting query callback throws: an Error, `undefined`, or another value. */
type Thrown = `an Error` | `undefined` | `a plain object`
type StatusHistory = {
  source: { syncMode: `eager` | `on-demand`; start: Start; rows: Array<Team> }
  input: Input
  /** How many of the first planned steps run after mount, before its flush. */
  beforeFlush: number
  steps: Array<Step>
}

const MAX_ROWS = 4
const MAX_STEPS = 12
const MAX_BEFORE_FLUSH = 3
const team = fc.constantFrom(...TEAMS)
const reportIndex = fc.constantFrom<ReportIndex>(0, 1, 2)
const input: fc.Arbitrary<Input> = fc.oneof(
  fc.record({
    form: fc.constantFrom(`callback` as const, `config` as const),
    findOne: fc.boolean(),
    pooled: fc.boolean(),
  }),
  fc.record({
    form: fc.constant(`reactive` as const),
    enabled: fc.boolean(),
    findOne: fc.boolean(),
    pooled: fc.boolean(),
    disabledAs: fc.constantFrom(`null` as const, `undefined` as const),
  }),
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
  fc.record({ kind: fc.constant(`toggle-then` as const) }),
  fc.record({ kind: fc.constant(`ready-crash` as const) }),
  fc.record({ kind: fc.constant(`reload` as const) }),
  fc.record({
    kind: fc.constant(`reject` as const),
    unread: fc.boolean(),
    value: fc.constantFrom<Thrown>(`an Error`, `undefined`, `a plain object`),
  }),
  fc.record({ kind: fc.constant(`cleanup` as const) }),
)
const statusHistory: fc.Arbitrary<StatusHistory> = fc.record({
  source: fc.record({
    syncMode: fc.constantFrom(`eager` as const, `on-demand` as const),
    start: fc.constantFrom<Start>(`ready`, `loading`, `fails`, `crashes`),
    rows: fc.array(team, { maxLength: MAX_ROWS }),
  }),
  input,
  beforeFlush: fc.nat({ max: MAX_BEFORE_FLUSH }),
  steps: fc.array(step, { maxLength: MAX_STEPS }),
})

/**
 * The steps whose effect on the source is synchronous: each is followed by a
 * read before any flush, and only these may run before the mount flush or
 * inside a `toggle-then`. The other steps complete through promises.
 */
const SYNCHRONOUS_STEPS = new Set<Step[`kind`]>([
  `insert`,
  `update`,
  `delete`,
  `markReady`,
  `fail`,
  `reportError`,
  `reportHealthy`,
])

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------
//
// The model replays the history over a plain source state: its phase, its
// rows, whether it was ever ready, whether its sync run stopped, whether an
// on-demand request is pending, and the problem its node shows; and over the
// binding: whether it is enabled, whether it is cleaned up, its readiness
// latch, and whether its current live query or supplied Collection was ever
// ready. `resolve` and the model are one pass, because legality depends on
// the phase: a write needs a loading or ready source whose run did not stop
// before readiness, `markReady` an active run and no pending request,
// `settle` a pending request, `fail` a run that has not stopped, a crash an
// active source, a toggle a reactive input, and a cleanup a supplied
// Collection, after which nothing follows. Each rule cites its source:
//
// - A live query takes its source's worst status (`crashed` over `error` over
//   `loading`) until its initial-query readiness; after it only `crashed`
//   propagates (law 16; error-handling "Two rules make status predictable").
// - Initial readiness needs the eager source ready, or the on-demand request
//   settled; an on-demand source's own readiness does not gate it (law 10).
// - `fail()` before Collection readiness is status `error`; after it, the
//   node's `error`, and every later report throws; a crash is `crashed` from
//   any active status, and calls after it do nothing; `markReady` after the
//   run is ready, or after its `fail`, does nothing (law 16; the sync adapter
//   calls).
// - `reportError(e)` adds its failure unless `e` is listed; `reportHealthy()`
//   clears them; `reportHealthy(e)` removes `e`'s failure; reports throw
//   before the first ready (the sync adapter calls).
// - A subscriber starts a live query (live-queries guide, `startSync`), so a
//   supplied live query is started by the settled read; at an earlier read,
//   one not started at creation may still be `idle`.
// - The rows a source delivered stay at `error` and `crashed` (decision 5),
//   and a write the sync adapter makes after its own `fail()` after readiness
//   still applies (decision 12); cleanup discards them (law 16).
// - A throw-surface binding routes a read of `data` to its error boundary at
//   `error` or `crashed` only while its current live query or supplied
//   Collection was never ready (decision 11).
// - A `reload()` of the binding's Collection after its source's run stopped
//   starts a run that succeeds with the source's rows: everything is ready
//   again with no problem, and a live query created after the failure holds
//   the rows like any other (decision 13). A write after `fail()` before
//   readiness applies to the source (decision 17); a live query at `error`
//   keeps the rows it held and takes none of it (decision 18).
// - A rejected input keeps the status the binding showed before it, for a
//   driver whose rule is the last snapshot (decision 15); nothing follows it.
// - Ready and then crashed in one framework update is still ever ready
//   (decision 11).
// - A pooled query's results are the same as an unpooled one's (live-queries
//   guide, pooling). A pool serves an eager list query, so `resolve` reads
//   `pooled` as unpooled with an on-demand source or `findOne`.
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

/**
 * A step after `resolve`: a write carries its row, and `during` marks the
 * synchronous step a `toggle-then` runs before its flush.
 */
type PlanStep = (
  | { kind: `insert` | `update` | `delete`; row: StatusRow }
  | Exclude<Step, { kind: `insert` | `update` | `delete` }>
) & { during?: true }
type StatusPlan = {
  history: StatusHistory
  syncMode: `eager` | `on-demand`
  start: Start
  /** Whether the binding passes `pooledLiveQueries` and a pool can serve it. */
  pooled: boolean
  findOne: boolean
  initial: Array<StatusRow>
  /** How many of `steps`, from the first, run before the mount flush. */
  beforeFlush: number
  steps: Array<PlanStep>
}

type RowsOwed =
  { kind: `undefined` } | { kind: `list` | `one of`; rows: Array<string> }
type CollectionOwed = `undefined` | `a Collection` | `the supplied Collection`
type HealthOwed = {
  rootError: `null` | `any`
  hasErrors: boolean
  node: { status: Phase; failureReason: Problem | null; error: Problem | null }
  /** Whether the tree must be the same object as at the previous settled read. */
  same: boolean | null
}
/** What the binding shows at one moment, by the model. */
type BindingOwed = {
  /** Every status the read may show, in order of preference. */
  status: Array<string>
  rows: RowsOwed
  /** Whether a throw-surface driver routes a `data` read to its boundary. */
  boundary: boolean
  collection: CollectionOwed
}
/** A read the model predicts. */
type ReadOwed = BindingOwed & {
  kind: `read`
  checkpoint: string
  health?: HealthOwed | `undefined`
  /**
   * For a toggle: the states its published turns may show, in order; the last
   * published turn must show the last of them.
   */
  turns?: Array<BindingOwed>
}
/**
 * A read after a rejected input: the status the binding showed before it,
 * owed only by a driver whose rule is to keep the last snapshot.
 */
type RejectedOwed = { kind: `rejected`; checkpoint: string; status: string }
/** A read right after a synchronous step: it owes the mirror relation. */
type MirrorOwed = {
  kind: `mirror`
  checkpoint: string
  collection: CollectionOwed
  findOne: boolean
  /** Whether the current live query or supplied Collection was ever ready. */
  readyBefore: boolean
}
/** A report step's outcome. */
type ReportOwed = { kind: `report`; checkpoint: string; throws: boolean }
type Owed = ReadOwed | MirrorOwed | ReportOwed | RejectedOwed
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
  `markReady that does nothing`,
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
  `disabled input returns undefined`,
  `enabled after disabled`,
  `disabled after enabled`,
  `reactive findOne`,
  `pooled query`,
  `live query created after its source failed`,
  `pooled live query created after its source failed`,
  `reads before the first flush after a source change`,
  `write after an on-demand query's source is ready`,
  `write after a failed first load`,
  `live query at error takes no write`,
  `pooled live query at error takes no write`,
  `reload after a failure`,
  `live query created after its source failed, then reloaded`,
  `pooled live query created after its source failed, then reloaded`,
  `ready then crash in one framework update`,
  `source step during an input change`,
  `rejected input`,
  `rejected input before any read`,
  `rejection that throws undefined`,
  `rejection that throws a plain object`,
  `supplied source`,
  `supplied live query not started`,
  `live query built with startSync`,
  `live query built by liveQueryCollectionOptions`,
  `live query with replaced utils`,
  `live query built by DbClient`,
  `cleaned-up supplied Collection`,
] as const
type StatusState = (typeof states)[number]
/** Judged only for a driver whose fields read synchronously (mirror reads). */
const READS_BEFORE_FLUSH: StatusState = `reads before the first flush after a source change`

const rowId = (index: number) => `r${String(index).padStart(2, `0`)}`
const canonical = (fields: Record<string, unknown>) =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(fields).sort(([left], [right]) => (left < right ? -1 : 1)),
    ),
  )
const rowValue = (row: StatusRow) => canonical({ id: row.id, team: row.team })

const isLiveQuery = (bound: Input) =>
  bound.form === `callback` ||
  bound.form === `config` ||
  bound.form === `reactive` ||
  bound.form === `supplied live query`
const isSupplied = (bound: Input) =>
  bound.form === `supplied source` || bound.form === `supplied live query`
const isFailed = (status: unknown) => status === `error` || status === `crashed`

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
  const queried =
    bound.form === `callback` ||
    bound.form === `config` ||
    bound.form === `reactive`
  const findOne = queried && bound.findOne
  // A pool serves an eager list query; any other reads as unpooled.
  const pooled = queried && bound.pooled && syncMode === `eager` && !findOne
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
  // reloads the source for it (decision 7; error-handling: an `error`
  // "clears only through reload()").
  // A live query built over a source that failed at startup is created
  // after its failure too.
  let createdAfterFailure = start === `fails` && isLiveQuery(bound)
  // The rows a live query at `error` keeps: those it held when its source's
  // first load failed; it takes no later write (decision 18; error-handling:
  // a query at `error` "no longer updates").
  let heldRows: Array<StatusRow> | undefined
  let pending = syncMode === `on-demand` && enabled
  // Set inside `relatch` and `toggle`, so they are declared boolean.
  let latch = false as boolean
  let generationReady = false as boolean
  const relatch = () => {
    if (!isLiveQuery(bound) || !enabled) return
    if (
      syncMode === `eager` ? phase === `ready` : !pending && phase === `loading`
    )
      latch = true
  }

  if (start === `fails`) reached.add(`failed at startup`)
  if (start === `crashes`) reached.add(`crashed at startup`)
  if (bound.form === `disabled`) reached.add(`disabled input`)
  if (bound.form === `reactive`) {
    if (bound.findOne) reached.add(`reactive findOne`)
    if (!bound.enabled) {
      reached.add(`disabled input`)
      if (bound.disabledAs === `undefined`)
        reached.add(`disabled input returns undefined`)
    }
  }
  if (pooled) reached.add(`pooled query`)
  if (bound.form === `supplied source`) reached.add(`supplied source`)
  if (bound.form === `supplied live query`) {
    reached.add(
      bound.startSync
        ? `live query built with startSync`
        : `supplied live query not started`,
    )
    if (bound.built === `liveQueryCollectionOptions`)
      reached.add(`live query built by liveQueryCollectionOptions`)
    if (bound.built === `replaced utils`)
      reached.add(`live query with replaced utils`)
    if (bound.built === `DbClient`) reached.add(`live query built by DbClient`)
  }
  if (syncMode === `on-demand` && findOne)
    reached.add(`findOne over an on-demand source`)

  const status = (): string => {
    if (!enabled) return `disabled`
    if (cleanedUp) return `cleaned-up`
    if (!isLiveQuery(bound)) return phase
    if (phase === `crashed`) return `crashed`
    if (latch) return `ready`
    return phase === `error` ? `error` : `loading`
  }
  const noteShown = () => {
    if (status() === `ready`) generationReady = true
  }
  relatch()
  noteShown()
  const rowsOwed = (): RowsOwed => {
    if (!enabled) return { kind: `undefined` }
    const selected =
      cleanedUp || createdAfterFailure
        ? []
        : (isLiveQuery(bound)
            ? (heldRows ?? rows).filter((row) => row.team === `a`)
            : rows
          )
            .map(rowValue)
            .sort()
    return { kind: findOne ? `one of` : `list`, rows: selected }
  }
  const collectionOwed = (): CollectionOwed =>
    !enabled
      ? `undefined`
      : isSupplied(bound)
        ? `the supplied Collection`
        : `a Collection`
  const bindingAt = (settled: boolean): BindingOwed => {
    const current = status()
    // Before the hook subscribes, a supplied live query that was not started
    // at creation may still be idle (live-queries guide, `startSync`).
    const idleAllowed =
      !settled && bound.form === `supplied live query` && !bound.startSync
    return {
      status: idleAllowed ? [current, `idle`] : [current],
      rows: rowsOwed(),
      boundary: isFailed(current) && !generationReady,
      collection: collectionOwed(),
    }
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
  const readAt = (checkpoint: string, settled: boolean): ReadOwed => {
    const owed: ReadOwed = { kind: `read`, checkpoint, ...bindingAt(settled) }
    if (settled) {
      const health = healthOwed()
      if (health !== undefined) owed.health = health
    }
    return owed
  }
  const noteRows = () => {
    const current = status()
    const owed = rowsOwed()
    if (owed.kind === `undefined`) return
    if (current === `loading` && owed.rows.length > 0)
      reached.add(`rows before readiness`)
    if (current === `ready` && owed.rows.length === 0)
      reached.add(`ready with no rows`)
    if (isFailed(current) && owed.rows.length > 0)
      reached.add(`rows held at a failure`)
  }

  // A rejection before any read leaves out both reads at mount: the first
  // read of the binding comes after its input was rejected.
  const first = history.steps[0]
  const unread =
    bound.form === `reactive` && first?.kind === `reject` && first.unread
  const checkpoints: Array<Owed> = unread ? [] : [readAt(`mount read`, false)]
  // The settled read after mount comes once the steps before the flush ran.
  // Set inside `flush`, so it is declared boolean.
  let flushed: boolean = unread
  const flush = () => {
    if (flushed) return
    flushed = true
    checkpoints.push(readAt(`mount`, true))
    noteRows()
  }
  const steps: Array<PlanStep> = []
  let beforeFlush = 0
  // A `toggle-then` holds its settled read until the synchronous step after
  // it ran before the flush: the read, and the last published turn, show the
  // state after both; a turn may also show the state between them.
  let held:
    { index: number; before: BindingOwed; between: BindingOwed } | undefined
  const releaseHeld = () => {
    if (!held) return
    const owed = readAt(`step ${held.index}`, true)
    owed.turns = [held.before, held.between, bindingAt(true)]
    checkpoints.push(owed)
    noteRows()
    held = undefined
  }
  const crashSource = () => {
    // A crash while the input is disabled reaches no binding: the next read
    // shows a new live query, not a ready one that crashed.
    if (enabled)
      reached.add(
        latch || phase === `ready`
          ? `crash after readiness`
          : `crash before readiness`,
      )
    phase = `crashed`
    problem = { field: `error`, causes: [`crash`] }
  }
  // Nothing follows a rejected input (see the limits).
  let rejected = false as boolean
  for (const raw of history.steps) {
    if (cleanedUp || rejected || steps.length >= MAX_STEPS) break
    const during = held !== undefined && SYNCHRONOUS_STEPS.has(raw.kind)
    if (!during) releaseHeld()
    const early =
      !during &&
      !flushed &&
      steps.length < history.beforeFlush &&
      SYNCHRONOUS_STEPS.has(raw.kind)
    if (!early) flush()
    const index = steps.length
    const active = phase === `loading` || phase === `ready`
    let throws: boolean | undefined
    let planned: PlanStep | undefined
    let turnsBefore: BindingOwed | undefined
    // Whether the step changed what a read shows: a `markReady` that does
    // nothing changes nothing.
    let changes = true
    switch (raw.kind) {
      case `insert`:
      case `update`:
      case `delete`: {
        // A write after the run's own `fail()` applies to the source before
        // readiness too (decision 17); a live query at `error` takes none
        // of it (decision 18).
        const failedFirstLoad = phase === `error` && stopped && !latch
        if (!active && !failedFirstLoad) break
        if (failedFirstLoad) {
          reached.add(`write after a failed first load`)
          if (isLiveQuery(bound) && enabled && !createdAfterFailure) {
            reached.add(`live query at error takes no write`)
            if (pooled) reached.add(`pooled live query at error takes no write`)
          }
        }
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
        if (syncMode === `on-demand` && latch && phase === `ready` && enabled)
          reached.add(`write after an on-demand query's source is ready`)
        break
      }
      case `markReady`:
        // Whether a source's readiness covers pending demand is open (see
        // the limits), so `markReady` waits for the request to settle.
        if (pending || start === `crashes`) break
        if (phase === `loading` && !stopped) {
          phase = `ready`
          everReady = true
        } else if (phase === `ready` || (phase === `error` && stopped)) {
          reached.add(`markReady that does nothing`)
          changes = false
        } else break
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
          if (!latch) heldRows = rows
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
        crashSource()
        planned = raw
        break
      case `ready-crash`:
        // Ready, then crashed, in one framework update: the Collection was
        // ready, so a throw-surface binding keeps its rows (decision 11).
        if (pending || start === `crashes` || phase !== `loading` || stopped)
          break
        phase = `ready`
        everReady = true
        relatch()
        noteShown()
        reached.add(`ready then crash in one framework update`)
        crashSource()
        planned = raw
        break
      case `reload`:
        // A reload of the binding's Collection after its source's run
        // stopped starts a run that succeeds with the rows the source holds:
        // the source and the query are ready again, the problem clears, and
        // a live query created after the failure loads like any other
        // (decision 13; error-handling: an `error` "clears only through
        // reload()").
        if (syncMode !== `eager` || !enabled || !stopped || phase === `crashed`)
          break
        reached.add(`reload after a failure`)
        if (createdAfterFailure) {
          reached.add(
            `live query created after its source failed, then reloaded`,
          )
          if (pooled)
            reached.add(
              `pooled live query created after its source failed, then reloaded`,
            )
        }
        phase = `ready`
        everReady = true
        stopped = false
        problem = null
        createdAfterFailure = false
        heldRows = undefined
        planned = raw
        break
      case `reject`:
        if (bound.form !== `reactive`) break
        rejected = true
        reached.add(
          unread && index === 0
            ? `rejected input before any read`
            : `rejected input`,
        )
        if (raw.value === `undefined`)
          reached.add(`rejection that throws undefined`)
        if (raw.value === `a plain object`)
          reached.add(`rejection that throws a plain object`)
        planned = {
          kind: `reject`,
          unread: unread && index === 0,
          value: raw.value,
        }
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
      case `toggle-then`:
        if (bound.form !== `reactive`) break
        turnsBefore = bindingAt(true)
        enabled = !enabled
        if (enabled) reached.add(`enabled after disabled`)
        else {
          reached.add(`disabled after enabled`)
          if (bound.disabledAs === `undefined`)
            reached.add(`disabled input returns undefined`)
        }
        // A new live-query Collection starts its own latch, and holds no
        // rows when its source has already failed.
        latch = false
        generationReady = false
        createdAfterFailure =
          enabled && (phase === `error` || phase === `crashed`)
        if (createdAfterFailure) {
          reached.add(`live query created after its source failed`)
          if (pooled)
            reached.add(`pooled live query created after its source failed`)
        }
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
    if (!planned) {
      // A dropped step ran nothing before the held toggle's flush.
      if (during) releaseHeld()
      continue
    }
    if (planned.kind === `reject`) {
      // The status before the rejection is the last snapshot a driver with
      // that rule keeps (decision 15).
      const shown = status()
      steps.push(planned)
      checkpoints.push({
        kind: `rejected`,
        checkpoint: `step ${index}`,
        status: shown,
      })
      continue
    }
    relatch()
    noteShown()
    // A copy: the history step itself stays as generated.
    if (during) planned = { ...planned, during: true }
    steps.push(planned)
    // Only a binding with a read before the flush (see the mirror read
    // below) reaches a read after a source change that a read can show.
    if (early) {
      beforeFlush++
      if (
        changes &&
        !pooled &&
        planned.kind !== `reportError` &&
        planned.kind !== `reportHealthy`
      )
        reached.add(READS_BEFORE_FLUSH)
    }
    if (throws !== undefined)
      checkpoints.push({
        kind: `report`,
        checkpoint: `step ${index} report`,
        throws,
      })
    // Reading a pooled binding's Collection materializes a live-query
    // Collection under it, so a pooled binding has no mirror read.
    if (SYNCHRONOUS_STEPS.has(planned.kind) && !pooled)
      checkpoints.push({
        kind: `mirror`,
        checkpoint: `step ${index} now`,
        collection: collectionOwed(),
        findOne,
        readyBefore: generationReady,
      })
    if (planned.kind === `toggle` || planned.kind === `toggle-then`)
      checkpoints.push(readAt(`step ${index} read`, false))
    if (planned.kind === `toggle-then`) {
      held = { index, before: turnsBefore!, between: bindingAt(true) }
      continue
    }
    if (during) {
      reached.add(`source step during an input change`)
      releaseHeld()
      continue
    }
    if (early) continue
    const owed = readAt(`step ${index}`, true)
    if (turnsBefore) owed.turns = [turnsBefore, bindingAt(true)]
    checkpoints.push(owed)
    noteRows()
  }
  releaseHeld()
  flush()
  return {
    plan: {
      history,
      syncMode,
      start,
      pooled,
      findOne,
      initial,
      beforeFlush,
      steps,
    },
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
// every flag from `statusSurface()`; `state` and `collection`, then `data`,
// from `rows()`, with the rows as canonical selected values (sorted, so order
// is free) and the keyed `state` entries; and at a settled read the health
// tree: the root's `error` and `hasErrors`, the source node's status and
// problem with each failure's message and cause by which value it is, and
// whether the tree is the object the previous settled read saw. `collection`
// is recorded as the supplied Collection by identity, or as a Collection by
// its shape (an `id` and `subscribeChanges`). At a read right after a
// synchronous step it also records that Collection's own `status` and rows.
// After a toggle it records each turn the binding published, from just
// before the input changed until it settled.

type DataSeen =
  | `undefined`
  | `not a row list`
  | Array<string>
  | { one: string | null }
  | { threw: string }
type StateSeen = `undefined` | `not a map` | Array<string>
type CollectionSeen =
  | `undefined`
  | `null`
  | `the supplied Collection`
  | `a Collection`
  | `another value`
type RowsSeen =
  | { data: DataSeen; state: StateSeen; collection: CollectionSeen }
  | { threw: string }
/** The binding's Collection at a read before a flush. */
type MirrorSeen =
  | { status: unknown; rows: Array<string>; entries: Array<string> }
  | `no Collection`
type TurnSeen = { status: unknown; data: DataSeen; state: StateSeen }
/** A field the tree leaves out, which its type requires as a problem or null. */
const OMITTED = `(omitted)`
type ProblemSeen =
  | {
      message: string
      cause: string
      failures: Array<{ message: string; cause: string }>
    }
  | null
  | typeof OMITTED
type HealthSeen =
  | `undefined`
  | {
      rootError: string | null | typeof OMITTED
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
  mirror?: MirrorSeen
  turns?: Array<TurnSeen>
}
type ReportSeen = { threw: boolean }
/** A read after a rejected input. */
type RejectedSeen = {
  ran: boolean
  /** The first value the adapter reported the rejection with. */
  reported: ReportedSeen
} & (Pick<ReadSeen, `status` | `flags` | `hasErrors`> | { threw: string })
/**
 * The first value an adapter reported a rejected input with, against the value
 * its query callback threw: that value, an Error that is not it (with the
 * value as its `cause`, another `cause`, or none), any other value, or no
 * report at all.
 */
type ReportedSeen =
  | `the thrown value`
  | {
      error:
        | `caused by the thrown value`
        | `caused by another value`
        | `with no cause`
    }
  | `another value`
  | `nothing`
/** A reactive input's parameter: enabled, disabled, or a callback that throws. */
type Param = `on` | `off` | `reject`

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

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error)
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
const entrySeen = ([key, row]: readonly [unknown, unknown]) =>
  `${String(key)}=${seenValue(row)}`
const hasEntries = (
  state: unknown,
): state is { entries: () => Iterable<readonly [unknown, unknown]> } =>
  typeof (state as { entries?: unknown } | null)?.entries === `function`
/** A keyed map, reactive or not: an array also has `entries`, but no `get`. */
const isKeyedMap = (
  state: unknown,
): state is { entries: () => Iterable<readonly [unknown, unknown]> } =>
  hasEntries(state) && typeof (state as { get?: unknown }).get === `function`
const dataSeenOf = (data: unknown, findOne: boolean): DataSeen =>
  data === undefined
    ? `undefined`
    : findOne && !Array.isArray(data)
      ? { one: data === null ? null : seenValue(data) }
      : Array.isArray(data)
        ? data.map(seenValue).sort()
        : `not a row list`
const isCollectionShaped = (value: object) =>
  typeof (value as { id?: unknown }).id === `string` &&
  typeof (value as { subscribeChanges?: unknown }).subscribeChanges ===
    `function`

function rowsOf(
  read: ReturnType<LiveQueryHandle[`rows`]>,
  findOne: boolean,
  supplied: unknown,
  pooled: boolean,
): RowsSeen {
  const { data, state, collection } = read
  return {
    // A pooled binding's public Collection materializes a live-query
    // Collection on any property read, so only its kind is recorded.
    collection:
      collection === undefined
        ? `undefined`
        : collection === null
          ? `null`
          : collection === supplied
            ? `the supplied Collection`
            : typeof collection === `object` &&
                (pooled || isCollectionShaped(collection))
              ? `a Collection`
              : `another value`,
    data:
      `dataError` in read
        ? { threw: messageOf(read.dataError) }
        : dataSeenOf(data, findOne),
    state:
      state === undefined
        ? `undefined`
        : isKeyedMap(state)
          ? [...state.entries()].map(entrySeen).sort()
          : `not a map`,
  }
}

function mirrorOf(collection: unknown): MirrorSeen {
  if (typeof collection !== `object` || collection === null)
    return `no Collection`
  if (!hasEntries(collection)) return `no Collection`
  const entries = [...collection.entries()]
  return {
    status: (collection as { status?: unknown }).status,
    rows: entries.map(([, row]) => seenValue(row)).sort(),
    entries: entries.map(entrySeen).sort(),
  }
}

function turnsOf(
  handle: ControllableHandle<Param>,
  from: number,
  findOne: boolean,
): Array<TurnSeen> {
  const statuses = handle.statusPublications()
  const stateTurns = handle.statePublications()
  return handle
    .publications()
    .slice(from)
    .map((data, at) => {
      const state = stateTurns[from + at]
      return {
        status: statuses[from + at],
        data: dataSeenOf(data, findOne),
        state:
          state === null || state === undefined
            ? `undefined`
            : Array.isArray(state)
              ? (state as Array<readonly [unknown, unknown]>)
                  .map(entrySeen)
                  .sort()
              : `not a map`,
      }
    })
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
        collectionOptions(id, () =>
          liveQueryCollectionOptions({ id, query, startSync }),
        ),
      ) as AnyCollection,
      release: () => client.cleanup(),
    }
  }
  const options = liveQueryCollectionOptions({ id, query, startSync })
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
        const { history, findOne, pooled } = plan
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
        // The value the rejecting callback throws, which the adapter must
        // report as itself (decision 19).
        const rejectStep = plan.steps.find(
          (planned) => planned.kind === `reject`,
        )
        const rejection: unknown =
          rejectStep?.kind !== `reject` || rejectStep.value === `an Error`
            ? new Error(`conformance: rejected input`)
            : rejectStep.value === `undefined`
              ? undefined
              : { rejected: `conformance` }
        // The first value the adapter reported the rejection with: a rejected
        // change or flush, or a read that throws.
        let reported: { value: unknown } | undefined
        // Whether the binding ran the callback that throws, so a binding that
        // ignored the rejected input cannot pass as keeping its snapshot.
        let rejected = false
        const labels = new Map<unknown, Label>([
          [reports[0], `report 0`],
          [reports[1], `report 1`],
          [reports[2], `report 2`],
          [failure, `fail`],
          [crash, `crash`],
          [source.startupError, `startup`],
        ])
        const labelOf = (cause: unknown) => labels.get(cause) ?? `another value`
        const query: QueryBuild = (q) => {
          const filtered = q
            .from({ items: source.collection })
            .where(({ items }: { items: StatusRow }) =>
              driver.ops.eq(items.team, `a`),
            )
          // A pool serves a query that filters only by `eq`, so a pooled
          // query selects the source rows, which are `{ id, team }` too.
          const selected = pooled
            ? filtered
            : filtered.select(({ items }: { items: StatusRow }) => ({
                id: items.id,
                team: items.team,
              }))
          return findOne ? selected.findOne() : selected
        }
        const pool = pooled ? { pool: pooledLiveQueries } : undefined
        let supplied: AnyCollection | undefined
        let handle: LiveQueryHandle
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
          // An omitted field stays apart from an explicit null: HealthNode
          // requires each problem field to hold a problem or null.
          const problemOf = (
            info: ProblemShape | null | undefined,
          ): ProblemSeen =>
            info === undefined
              ? OMITTED
              : info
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
            rootError:
              root.error === undefined
                ? OMITTED
                : root.error === null
                  ? null
                  : root.error.message,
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
        // `mirror` also records the binding's Collection, read in the same
        // synchronous turn as the hook.
        // `from` is the handle a setup read gets before the mount returns.
        const read = (
          settled: boolean,
          mirror = false,
          from: LiveQueryHandle = handle,
        ): ReadSeen => {
          const surface = from.statusSurface()
          let rows: RowsSeen
          let collection: unknown
          try {
            const raw = from.rows()
            rows = rowsOf(raw, findOne, supplied, pooled)
            collection = raw.collection
          } catch (error) {
            rethrowOracleFailure(error)
            rows = { threw: messageOf(error) }
          }
          return {
            status: surface.status,
            flags: Object.fromEntries(
              FLAGS.map((flag) => [flag, surface[flag]]),
            ) as ReadSeen[`flags`],
            hasErrors: (surface.health as { hasErrors?: unknown } | undefined)
              ?.hasErrors,
            rows,
            ...(settled && { health: healthOf(surface.health) }),
            ...(mirror && { mirror: mirrorOf(collection) }),
          }
        }
        // A driver whose read after mount would follow the framework's first
        // effects takes the mount read inside the framework's setup instead,
        // where a component body reads the hook (Solid).
        let setupSeen: ReadSeen | undefined
        // A rejection before any read takes no read at mount, not even this.
        const unread = plan.steps[0]?.kind === `reject` && plan.steps[0].unread
        const mounted = <H extends LiveQueryHandle>(mount: () => H): H =>
          driver.mountWithSetupRead && !unread
            ? driver.mountWithSetupRead(mount, (early) => {
                setupSeen = read(false, false, early)
              })
            : mount()
        switch (bound.form) {
          case `callback`:
            // A pooled callback passes an option, so it takes the config form.
            handle = mounted(() =>
              pool ? driver.mountConfig(query, pool) : driver.mount(query),
            )
            break
          case `config`:
            handle = mounted(() => driver.mountConfig(query, pool))
            break
          case `reactive`: {
            const disabled = bound.disabledAs === `null` ? null : undefined
            // A rejection before any read mounts with nothing that reads.
            const mountReactive =
              (unread && driver.mountControllableUnread) ||
              driver.mountControllable
            handle = mounted(() =>
              mountReactive<Param>(
                (q, param) => {
                  if (param === `reject`) {
                    rejected = true
                    throw rejection
                  }
                  return param === `on` ? query(q) : disabled
                },
                bound.enabled ? `on` : `off`,
                pool,
              ),
            )
            break
          }
          case `disabled`:
            handle = mounted(() => driver.mountDisabled())
            break
          case `supplied source`:
            supplied = source.collection
            handle = mounted(() => driver.mountCollection(source.collection))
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
            handle = mounted(() => driver.mountCollection(built.collection))
            break
          }
        }
        unmount = () => handle.unmount()
        let enabledNow = bound.form === `reactive` && bound.enabled

        // A synchronous step: its source call, its report's outcome, and,
        // for a driver whose fields read synchronously, the read right after
        // it, before any flush.
        const runNow = (index: number, planned: PlanStep) => {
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
            case `fail`:
              source.fail(failure)
              break
            case `reportError`:
            case `reportHealthy`: {
              let threw = false
              try {
                if (planned.kind === `reportError`)
                  source.reportError(reports[planned.error])
                else if (planned.error === null) source.reportHealthy()
                else source.reportHealthy(reports[planned.error])
              } catch {
                threw = true
              }
              observe(`step ${index} report`, { threw } satisfies ReportSeen)
              break
            }
          }
          if (driver.synchronousReads && !pooled)
            observe(`step ${index} now`, read(false, true))
        }
        // After a rejected input a read records whether the status surface
        // threw, and the status and flags when it did not. A data read that
        // throws reports the rejection too, as an error boundary sees it
        // (Solid's accessor); its rows are not judged.
        const rejectedRead = (): RejectedSeen => {
          let surface: ReturnType<LiveQueryHandle[`statusSurface`]>
          try {
            surface = handle.statusSurface()
          } catch (error) {
            rethrowOracleFailure(error)
            reported ??= { value: error }
            return { ran: rejected, ...reportOf(), threw: messageOf(error) }
          }
          try {
            const rows = handle.rows()
            if (`dataError` in rows) reported ??= { value: rows.dataError }
          } catch (error) {
            rethrowOracleFailure(error)
            reported ??= { value: error }
          }
          return {
            ran: rejected,
            ...reportOf(),
            status: surface.status,
            flags: Object.fromEntries(
              FLAGS.map((flag) => [flag, surface[flag]]),
            ) as ReadSeen[`flags`],
            hasErrors: (surface.health as { hasErrors?: unknown } | undefined)
              ?.hasErrors,
          }
        }
        // The check, not the driver, decides which of these the adapter's
        // rule allows, so a wrapper with the wrong cause stays visible.
        const reportOf = (): { reported: ReportedSeen } => {
          if (reported === undefined) return { reported: `nothing` }
          const { value } = reported
          if (Object.is(value, rejection))
            return { reported: `the thrown value` }
          if (Object.prototype.toString.call(value) !== `[object Error]`)
            return { reported: `another value` }
          return {
            reported: {
              error: !Object.hasOwn(value as object, `cause`)
                ? `with no cause`
                : Object.is((value as { cause: unknown }).cause, rejection)
                  ? `caused by the thrown value`
                  : `caused by another value`,
            },
          }
        }
        const run = async (
          index: number,
          planned: PlanStep,
        ): Promise<Array<TurnSeen> | `rejected` | undefined> => {
          if (SYNCHRONOUS_STEPS.has(planned.kind)) {
            runNow(index, planned)
            return undefined
          }
          let turns: Array<TurnSeen> | undefined
          switch (planned.kind) {
            case `settle`:
              source.settle()
              break
            case `crash`:
              await source.crash(crash)
              break
            case `ready-crash`: {
              // One framework update holds both, where the driver has one.
              let crashed: Promise<void> | undefined
              const update = driver.batch ?? ((both: () => void) => both())
              update(() => {
                source.markReady()
                crashed = source.crash(crash)
              })
              await crashed
              break
            }
            case `reload`:
              await (supplied ?? handle.collection())!.reload()
              break
            case `toggle`:
            case `toggle-then`: {
              const controllable = handle as ControllableHandle<Param>
              const from = controllable.publications().length
              enabledNow = !enabledNow
              const next = plan.steps[index + 1]
              await controllable.setParam(
                enabledNow ? `on` : `off`,
                undefined,
                () => {
                  observe(`step ${index} read`, read(false))
                  // The step a `toggle-then` holds runs here, after the
                  // input changed and before the framework flushes.
                  if (next?.during) runNow(index + 1, next)
                },
              )
              await handle.flush()
              turns = turnsOf(controllable, from, findOne)
              break
            }
            case `reject`: {
              // Each adapter keeps its own rule for the rejection itself, so
              // a throw from the change or the flush is not an observation.
              const controllable = handle as ControllableHandle<Param>
              await controllable.setParam(`reject`).catch((error: unknown) => {
                reported ??= { value: error }
              })
              await handle.flush().catch((error: unknown) => {
                reported ??= { value: error }
              })
              observe(`step ${index}`, rejectedRead())
              return `rejected`
            }
            case `cleanup`:
              await supplied!.cleanup()
              break
          }
          return turns
        }

        if (!unread) {
          observe(`mount read`, setupSeen ?? read(false))
          for (const [index, planned] of plan.steps.entries()) {
            if (index === plan.beforeFlush) break
            await run(index, planned)
          }
          await handle.flush()
          observe(`mount`, read(true))
        }
        for (const [index, planned] of plan.steps.entries()) {
          if (index < plan.beforeFlush || planned.during) continue
          const turns = await run(index, planned)
          if (turns === `rejected`) break
          await handle.flush()
          observe(`step ${index}`, { ...read(true), ...(turns && { turns }) })
        }
      } catch (error) {
        rethrowOracleFailure(error)
        observe(`production error`, {
          name: error instanceof Error ? error.name : typeof error,
          message: messageOf(error),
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
// one to the law's judge for its kind, so the first wrong observation is the
// one reported. A read the driver never recorded is a production error when
// production threw, and a missing observation otherwise. A read before a
// flush is judged only for a driver whose fields read synchronously: a
// render-based hook shows its last render there, which no law speaks about.

type Judges = {
  read?: (seen: ReadSeen, owed: ReadOwed) => Verdict | undefined
  mirror?: (seen: ReadSeen, owed: MirrorOwed) => Verdict | undefined
  report?: (seen: ReportSeen, owed: ReportOwed) => Verdict | undefined
  rejected?: (seen: RejectedSeen, owed: RejectedOwed) => Verdict | undefined
}

const observed = (trace: ReadonlyArray<Observation>, checkpoint: string) =>
  trace.find((entry) => entry.checkpoint === checkpoint)?.value

function walk(
  law: string,
  trace: ReadonlyArray<Observation>,
  expected: StatusExpected,
  driver: LiveQueryDriver,
  judges: Judges,
): Verdict {
  const thrown = observed(trace, `production error`) as
    { name: string; message: string } | undefined
  for (const owed of expected.checkpoints) {
    if (owed.kind === `mirror` && !driver.synchronousReads) continue
    const seen = observed(trace, owed.checkpoint)
    if (seen === undefined)
      return violation(
        owed.checkpoint,
        thrown
          ? `production threw ${thrown.name}: ${thrown.message}`
          : `the driver recorded no "${owed.checkpoint}"`,
        law,
      )
    const wrong =
      owed.kind === `read`
        ? judges.read?.(seen as ReadSeen, owed)
        : owed.kind === `mirror`
          ? judges.mirror?.(seen as ReadSeen, owed)
          : owed.kind === `rejected`
            ? judges.rejected?.(seen as RejectedSeen, owed)
            : judges.report?.(seen as ReportSeen, owed)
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

/** The status a read before a flush owes: its Collection's, or `disabled`. */
const mirroredStatus = (seen: ReadSeen) =>
  seen.mirror === undefined || seen.mirror === `no Collection`
    ? `disabled`
    : seen.mirror.status

/**
 * Whether an adapter's rule allows the first report of a rejected input:
 * the thrown value itself (decision 19), or, only for a driver that declares
 * its framework's wrapper, an Error whose cause is exactly that value.
 */
const reportAllowed = (driver: LiveQueryDriver, reported: ReportedSeen) =>
  reported === `the thrown value` ||
  (driver.rejectionReport === `the value or an Error caused by it` &&
    typeof reported === `object` &&
    reported.error === `caused by the thrown value`)

// Lifecycle compares the startup outcome, then the status at every read.
function checkLifecycle(driver: LiveQueryDriver) {
  return (
    _plan: StatusPlan,
    trace: ReadonlyArray<Observation>,
    expected: StatusExpected,
  ): Verdict => {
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
    return walk(law, trace, expected, driver, {
      read: (seen, owed) =>
        owed.status.includes(seen.status as string)
          ? undefined
          : differs(
              owed.checkpoint,
              law,
              seen.status,
              owed.status[0],
              `the binding shows the wrong status`,
            ),
      mirror: (seen, owed) =>
        differs(
          owed.checkpoint,
          law,
          seen.status,
          mirroredStatus(seen),
          `before a flush, the binding's status is not its Collection's status`,
        ),
      // Every adapter reports a rejected input with the value its callback
      // threw (decision 19), or, where its framework wraps a thrown value
      // that is not an Error, with that wrapper, an Error whose cause is
      // exactly the value (decision 19's Solid amendment); only an adapter
      // whose rule keeps the last snapshot owes a status after it (decision
      // 15).
      rejected: (seen, owed) =>
        !seen.ran
          ? violation(
              owed.checkpoint,
              `the binding never ran the query callback that rejects the input`,
              law,
            )
          : !reportAllowed(driver, seen.reported)
            ? violation(
                owed.checkpoint,
                `the adapter reported the rejected input with ${JSON.stringify(seen.reported)}, not the value its callback threw${driver.rejectionReport === undefined ? `` : ` or an Error caused by it`}`,
                law,
              )
            : driver.rejectedInputReads !== `last snapshot`
              ? undefined
              : `threw` in seen
                ? violation(
                    owed.checkpoint,
                    `reading the status after a rejected input threw: ${seen.threw}`,
                    law,
                  )
                : differs(
                    owed.checkpoint,
                    law,
                    seen.status,
                    owed.status,
                    `after a rejected input, the status is not the last one shown`,
                  ),
    })
  }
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
function checkFlags(driver: LiveQueryDriver) {
  return (
    _plan: StatusPlan,
    trace: ReadonlyArray<Observation>,
    expected: StatusExpected,
  ): Verdict => {
    const law = `flags`
    const judge = (
      seen: Pick<ReadSeen, `status` | `flags` | `hasErrors`>,
      owed: ReadOwed | MirrorOwed | RejectedOwed,
    ) =>
      differs(
        owed.checkpoint,
        law,
        seen.flags,
        flagsFor(seen.status, seen.hasErrors),
        `a flag disagrees with the status it was read with`,
      )
    return walk(law, trace, expected, driver, {
      read: judge,
      mirror: judge,
      rejected: (seen, owed) =>
        driver.rejectedInputReads !== `last snapshot`
          ? undefined
          : `threw` in seen
            ? violation(
                owed.checkpoint,
                `reading a flag after a rejected input threw: ${seen.threw}`,
                law,
              )
            : judge(seen, owed),
    })
  }
}

// Rows compare `data`, `state` and `collection` with the selected rows the
// source holds. A `findOne` result is any one selected row, and its `state`
// holds that row. Where the model routes a read to an error boundary, a
// throw-surface driver's `data` must throw (`throws`), and a published turn
// paints no rows (`undefined`); everywhere else `data` returns.
type RowsExpected = {
  data: DataSeen | `throws`
  state: StateSeen
  collection: CollectionSeen
}
const entriesOf = (values: ReadonlyArray<string>) =>
  values
    .map((value) => `${(JSON.parse(value) as { id: string }).id}=${value}`)
    .sort()
function expectedRows(
  binding: BindingOwed,
  seenStatus: unknown,
  seenData: DataSeen,
  atBoundary: `throws` | `undefined` | undefined,
): RowsExpected {
  const { rows, collection } = binding
  // A supplied live query that the binding has not started yet holds no
  // rows at a read before the binding settles; it is never a findOne.
  if (
    seenStatus === `idle` &&
    binding.status.includes(`idle`) &&
    rows.kind !== `undefined`
  )
    return { data: [], state: [], collection }
  if (rows.kind === `undefined`)
    return { data: `undefined`, state: `undefined`, collection: `undefined` }
  if (rows.kind === `list`)
    return {
      data: atBoundary ?? rows.rows,
      state: entriesOf(rows.rows),
      collection,
    }
  const one =
    typeof seenData === `object` && `one` in seenData ? seenData.one : null
  const chosen = one !== null && rows.rows.includes(one) ? one : rows.rows.at(0)
  return chosen === undefined
    ? { data: atBoundary ?? `undefined`, state: [], collection }
    : {
        data: atBoundary ?? { one: chosen },
        state: entriesOf([chosen]),
        collection,
      }
}
const threwData = (data: DataSeen) =>
  typeof data === `object` && `threw` in data
function compareRows(
  checkpoint: string,
  law: string,
  rows: Exclude<RowsSeen, { threw: string }>,
  owed: RowsExpected,
  difference: string,
): Verdict | undefined {
  // The boundary's thrown value is not judged, only that `data` threw.
  const seen =
    owed.data === `throws` && threwData(rows.data)
      ? { ...rows, data: `throws` }
      : rows
  return differs(checkpoint, law, seen, owed, difference)
}
const sameJson = (left: unknown, right: unknown) =>
  JSON.stringify(left) === JSON.stringify(right)

function checkRows(driver: LiveQueryDriver) {
  const throwSurface = driver.errorSurface === `throw`
  return (
    plan: StatusPlan,
    trace: ReadonlyArray<Observation>,
    expected: StatusExpected,
  ): Verdict => {
    const law = `rows`
    // A published turn is coherent when it shows the binding's state before
    // the input change, its state after it, or a load with no rows yet.
    const coherent = (turn: TurnSeen, binding: BindingOwed) => {
      if (!binding.status.includes(turn.status as string)) return false
      const owed = expectedRows(
        binding,
        turn.status,
        turn.data,
        throwSurface && binding.boundary ? `undefined` : undefined,
      )
      return sameJson(
        { data: turn.data, state: turn.state },
        { data: owed.data, state: owed.state },
      )
    }
    const settling = (turn: TurnSeen) =>
      (turn.status === `loading` || turn.status === `idle`) &&
      sameJson(turn.data, plan.findOne ? `undefined` : []) &&
      sameJson(turn.state, [])
    return walk(law, trace, expected, driver, {
      read: (seen, owed) => {
        const rows = seen.rows
        if (`threw` in rows)
          return violation(
            owed.checkpoint,
            `reading the rows threw: ${rows.threw}`,
            law,
          )
        const wrong = compareRows(
          owed.checkpoint,
          law,
          rows,
          expectedRows(
            owed,
            seen.status,
            rows.data,
            throwSurface && owed.boundary ? `throws` : undefined,
          ),
          owed.rows.kind === `undefined`
            ? `a disabled binding's data, state and collection are not undefined`
            : throwSurface && owed.boundary
              ? `a failed result that was never ready did not throw from data for its error boundary`
              : `the binding's rows or Collection are not the selected rows its source holds`,
        )
        if (wrong || !owed.turns) return wrong
        // The framework publishes at least once for the change, and its last
        // publication shows the settled state (decision 14).
        const last = seen.turns?.at(-1)
        if (!last)
          return violation(
            owed.checkpoint,
            `the binding published nothing for the input change`,
            law,
          )
        const allowed = owed.turns
        if (!coherent(last, allowed.at(-1)!))
          return violation(
            owed.checkpoint,
            `the last value published for the input change is not the settled state: ${JSON.stringify(last)}`,
            law,
          )
        const torn = seen.turns!.find(
          (turn) =>
            !allowed.some((state) => coherent(turn, state)) && !settling(turn),
        )
        return torn
          ? violation(
              owed.checkpoint,
              `a value published during the input change is neither the state before it, a state after it, nor a load with no rows: ${JSON.stringify(torn)}`,
              law,
            )
          : undefined
      },
      mirror: (seen, owed) => {
        const rows = seen.rows
        if (`threw` in rows)
          return violation(
            owed.checkpoint,
            `reading the rows threw: ${rows.threw}`,
            law,
          )
        const own = seen.mirror
        if (own === undefined || own === `no Collection`)
          return compareRows(
            owed.checkpoint,
            law,
            rows,
            {
              data: `undefined`,
              state: `undefined`,
              collection: owed.collection,
            },
            `before a flush, a binding with no Collection shows rows or a Collection`,
          )
        const throws = throwSurface && isFailed(own.status) && !owed.readyBefore
        const data: DataSeen | `throws` = throws
          ? `throws`
          : !owed.findOne
            ? own.rows
            : own.rows.length === 0
              ? `undefined`
              : own.rows.length === 1
                ? { one: own.rows[0]! }
                : own.rows
        return compareRows(
          owed.checkpoint,
          law,
          rows,
          { data, state: own.entries, collection: owed.collection },
          `before a flush, the binding's rows are not its Collection's rows`,
        )
      },
    })
  }
}

// Health compares each settled read's tree with the owed problem, and each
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
function checkHealth(driver: LiveQueryDriver) {
  return (
    _plan: StatusPlan,
    trace: ReadonlyArray<Observation>,
    expected: StatusExpected,
  ): Verdict => {
    const law = `health`
    return walk(law, trace, expected, driver, {
      report: (seen, owed) =>
        differs(
          owed.checkpoint,
          law,
          seen,
          { threw: owed.throws },
          owed.throws
            ? `a report the sync contract forbids returned`
            : `a report the sync contract allows threw`,
        ),
      read: (seen, owed) => {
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
          return violation(
            owed.checkpoint,
            `the binding has no health tree`,
            law,
          )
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
      },
    })
  }
}

// ---------------------------------------------------------------------------
// Histories
// ---------------------------------------------------------------------------
//
// Each constructed history enters its states with a fixed source, input and
// first steps, then keeps the generated steps after them, so the campaign
// still varies what follows. A history that ends in a cleanup keeps it last,
// after the generated steps, because nothing follows a cleanup.

type Head = Omit<StatusHistory, `beforeFlush`> & {
  beforeFlush?: number
  /** A step that stays last, after the generated steps. */
  last?: Step
}
const splice = (generated: StatusHistory, head: Head): StatusHistory => {
  const room = MAX_STEPS - (head.last ? 1 : 0)
  const steps = [...head.steps, ...generated.steps].slice(0, room)
  return {
    source: head.source,
    input: head.input,
    beforeFlush: head.beforeFlush ?? 0,
    steps: head.last ? [...steps, head.last] : steps,
  }
}
const query: Input = { form: `callback`, findOne: false, pooled: false }
const configInput: Input = { form: `config`, findOne: false, pooled: false }
const reactive = (
  enabled: boolean,
  options: Partial<Extract<Input, { form: `reactive` }>> = {},
): Input => ({
  form: `reactive`,
  enabled,
  findOne: false,
  pooled: false,
  disabledAs: `null`,
  ...options,
})
const ROWS_BEFORE_READINESS = `rows arrive before readiness`
const READY_EMPTY = `ready with no selected rows`
const ON_DEMAND = `an on-demand query settles before its source`
const ON_DEMAND_READY = `an on-demand list query takes writes after its source is ready`
const ON_DEMAND_READY_FIND_ONE = `an on-demand findOne query takes a write after its source is ready`
const FAILED_HOLDING_ROWS = `a first load fails after rows arrive, then crashes`
const SUPPLIED_FAILS = `a supplied source fails its first load`
const CRASH_LOADING = `a query's source crashes while loading`
const REPORTS = `sync reports after readiness, then fail`
const REPORT_BEFORE_READY = `a report before readiness, then a crash after it`
const STARTUP_FAILS = `a supplied source fails at startup`
const STARTUP_CRASHES = `a query's source crashes at startup`
const TOGGLES = `a reactive input enabled and disabled`
const REACTIVE_FIND_ONE = `a reactive findOne input disabled as undefined`
const EXPLICIT_DISABLED = `an explicitly disabled input`
const LATE_AFTER_CRASH = `a reactive input enabled again after its source crashed`
const LATE_AFTER_FAILURE = `a reactive input enabled again after a failed first load`
const POOLED_AFTER_CRASH = `a pooled reactive input enabled again after its source crashed`
const POOLED_AFTER_FAILURE = `a pooled reactive input enabled again after a failed first load`
const SUPPLIED_BEFORE_FLUSH = `a supplied source changes before the mount flush`
const QUERY_BEFORE_FLUSH = `a query's source changes before the mount flush`
const STARTED_BUILT = `a live query built with startSync, marked ready again`
const RELOAD_LATE = `a live query created after a failed first load, then reloaded`
const RELOAD_LATE_POOLED = `a pooled live query created after a failed first load, then reloaded`
const SUPPLIED_RELOAD = `a supplied source written after a failed first load, then reloaded`
const HELD_AT_FAILURE = `a live query at a failed first load is written to`
const POOLED_HELD_AT_FAILURE = `a pooled live query at a failed first load is written to, then reloaded`
const READY_CRASH = `a query's source marked ready and crashed in one update`
const DURING_READY = `a reactive input enabled while its source loads, marked ready before the flush`
const DURING_WRITE = `a reactive input enabled again, written before the flush`
const REJECTED = `a reactive input rejected after it showed rows`
const REJECTED_UNREAD = `a reactive input rejected before any read`
const builtHistory = (built: Built, startSync: boolean): Head => ({
  source: { syncMode: `eager`, start: `ready`, rows: [`a`, `b`] },
  input: { form: `supplied live query`, built, startSync },
  steps: [
    { kind: `reportError`, error: 0 },
    { kind: `reportHealthy`, error: null },
    { kind: `fail` },
    { kind: `insert`, team: `a` },
  ],
  last: { kind: `cleanup` },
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
        input: configInput,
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
        input: { form: `callback`, findOne: true, pooled: false },
        steps: [
          { kind: `insert`, team: `a` },
          { kind: `settle` },
          // The row leaves the selection, so the findOne result changes.
          { kind: `update`, at: 0, team: `b` },
          { kind: `fail` },
        ],
      }),
  },
  // The query settles, then its source becomes ready, and later writes still
  // reach a binding that stays ready: a row enters and one leaves the
  // selection (the removed lagging-source scenarios' update after markReady).
  {
    name: ON_DEMAND_READY,
    enters: [`write after an on-demand query's source is ready`],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `on-demand`, start: `loading`, rows: [`a`] },
        input: query,
        steps: [
          { kind: `settle` },
          { kind: `markReady` },
          { kind: `insert`, team: `a` },
          { kind: `update`, at: 0, team: `b` },
        ],
      }),
  },
  {
    name: ON_DEMAND_READY_FIND_ONE,
    enters: [`write after an on-demand query's source is ready`],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `on-demand`, start: `loading`, rows: [`b`] },
        input: { form: `callback`, findOne: true, pooled: false },
        steps: [
          { kind: `settle` },
          { kind: `markReady` },
          // The row enters the selection, so the findOne result appears.
          { kind: `update`, at: 0, team: `a` },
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
      `markReady that does nothing`,
    ],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `eager`, start: `loading`, rows: [`a`, `b`] },
        input: configInput,
        steps: [
          { kind: `fail` },
          { kind: `reportError`, error: 0 },
          { kind: `markReady` },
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
        steps: [{ kind: `insert`, team: `b` }, { kind: `fail` }],
        last: { kind: `cleanup` },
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
        input: reactive(false),
        steps: [
          { kind: `toggle` },
          { kind: `insert`, team: `a` },
          { kind: `toggle` },
          { kind: `toggle` },
        ],
      }),
  },
  {
    name: REACTIVE_FIND_ONE,
    enters: [`reactive findOne`, `disabled input returns undefined`],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `eager`, start: `ready`, rows: [`b`, `a`] },
        input: reactive(true, { findOne: true, disabledAs: `undefined` }),
        steps: [
          { kind: `toggle` },
          { kind: `insert`, team: `a` },
          { kind: `toggle` },
        ],
      }),
  },
  {
    name: LATE_AFTER_CRASH,
    enters: [`live query created after its source failed`],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `eager`, start: `ready`, rows: [`a`, `b`] },
        input: reactive(true),
        steps: [{ kind: `toggle` }, { kind: `crash` }, { kind: `toggle` }],
      }),
  },
  {
    name: LATE_AFTER_FAILURE,
    enters: [`live query created after its source failed`, `failed first load`],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `eager`, start: `loading`, rows: [`a`] },
        input: reactive(true),
        steps: [{ kind: `toggle` }, { kind: `fail` }, { kind: `toggle` }],
      }),
  },
  {
    name: POOLED_AFTER_CRASH,
    enters: [
      `pooled query`,
      `pooled live query created after its source failed`,
    ],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `eager`, start: `ready`, rows: [`a`, `b`] },
        input: reactive(true, { pooled: true }),
        steps: [{ kind: `toggle` }, { kind: `crash` }, { kind: `toggle` }],
      }),
  },
  {
    name: POOLED_AFTER_FAILURE,
    enters: [
      `pooled query`,
      `pooled live query created after its source failed`,
      `disabled input returns undefined`,
    ],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `eager`, start: `loading`, rows: [`a`] },
        input: reactive(true, { pooled: true, disabledAs: `undefined` }),
        steps: [{ kind: `toggle` }, { kind: `fail` }, { kind: `toggle` }],
      }),
  },
  {
    name: SUPPLIED_BEFORE_FLUSH,
    enters: [`reads before the first flush after a source change`],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `eager`, start: `loading`, rows: [`a`] },
        input: { form: `supplied source` },
        beforeFlush: 2,
        steps: [{ kind: `markReady` }, { kind: `insert`, team: `a` }],
      }),
  },
  {
    name: QUERY_BEFORE_FLUSH,
    enters: [`reads before the first flush after a source change`],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `eager`, start: `loading`, rows: [`a`] },
        input: query,
        beforeFlush: 3,
        steps: [
          { kind: `insert`, team: `a` },
          { kind: `markReady` },
          { kind: `update`, at: 0, team: `b` },
        ],
      }),
  },
  {
    name: RELOAD_LATE,
    enters: [
      `reload after a failure`,
      `live query created after its source failed, then reloaded`,
    ],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `eager`, start: `loading`, rows: [`a`, `b`] },
        input: reactive(true),
        steps: [
          { kind: `toggle` },
          { kind: `fail` },
          { kind: `toggle` },
          { kind: `reload` },
        ],
      }),
  },
  {
    name: RELOAD_LATE_POOLED,
    enters: [
      `reload after a failure`,
      `pooled live query created after its source failed, then reloaded`,
    ],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `eager`, start: `loading`, rows: [`a`, `b`] },
        input: reactive(true, { pooled: true }),
        // The write after the reload owes the same health tree as the read
        // before it: the reload's status reached the tree too.
        steps: [
          { kind: `toggle` },
          { kind: `fail` },
          { kind: `toggle` },
          { kind: `reload` },
          { kind: `delete`, at: 0 },
        ],
      }),
  },
  {
    name: HELD_AT_FAILURE,
    enters: [`live query at error takes no write`],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `eager`, start: `loading`, rows: [`a`, `b`] },
        input: query,
        steps: [
          { kind: `fail` },
          { kind: `insert`, team: `a` },
          { kind: `update`, at: 0, team: `b` },
        ],
      }),
  },
  {
    name: POOLED_HELD_AT_FAILURE,
    enters: [
      `pooled live query at error takes no write`,
      `reload after a failure`,
    ],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `eager`, start: `loading`, rows: [`a`, `b`] },
        input: { form: `callback`, findOne: false, pooled: true },
        steps: [
          { kind: `fail` },
          { kind: `insert`, team: `a` },
          { kind: `reload` },
          { kind: `insert`, team: `a` },
        ],
      }),
  },
  {
    name: SUPPLIED_RELOAD,
    enters: [`write after a failed first load`, `reload after a failure`],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `eager`, start: `loading`, rows: [`a`] },
        input: { form: `supplied source` },
        steps: [
          { kind: `fail` },
          { kind: `insert`, team: `b` },
          { kind: `reload` },
          { kind: `insert`, team: `a` },
        ],
      }),
  },
  {
    name: READY_CRASH,
    enters: [
      `ready then crash in one framework update`,
      `crash after readiness`,
    ],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `eager`, start: `loading`, rows: [`a`] },
        input: query,
        steps: [{ kind: `ready-crash` }],
      }),
  },
  {
    name: DURING_READY,
    enters: [`source step during an input change`],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `eager`, start: `loading`, rows: [`a`] },
        input: reactive(false),
        steps: [
          { kind: `toggle-then` },
          { kind: `markReady` },
          { kind: `insert`, team: `a` },
        ],
      }),
  },
  {
    name: DURING_WRITE,
    enters: [`source step during an input change`],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `eager`, start: `ready`, rows: [`a`, `b`] },
        input: reactive(true),
        steps: [
          { kind: `toggle` },
          { kind: `toggle-then` },
          { kind: `insert`, team: `a` },
        ],
      }),
  },
  // A rejection is the last step: the generated steps after it do not run.
  {
    name: REJECTED,
    enters: [`rejected input`, `rejection that throws undefined`],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `eager`, start: `ready`, rows: [`a`] },
        input: reactive(true),
        steps: [
          { kind: `insert`, team: `a` },
          { kind: `reject`, unread: false, value: `undefined` },
        ],
      }),
  },
  {
    name: REJECTED_UNREAD,
    enters: [
      `rejected input before any read`,
      `rejection that throws a plain object`,
    ],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `eager`, start: `ready`, rows: [`a`] },
        input: reactive(true),
        steps: [{ kind: `reject`, unread: true, value: `a plain object` }],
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
    name: STARTED_BUILT,
    enters: [
      `live query built with startSync`,
      `live query built by liveQueryCollectionOptions`,
      `markReady that does nothing`,
      `rows after a failure`,
    ],
    build: (generated: StatusHistory): StatusHistory =>
      splice(generated, {
        source: { syncMode: `eager`, start: `ready`, rows: [`a`, `b`] },
        input: {
          form: `supplied live query`,
          built: `liveQueryCollectionOptions`,
          startSync: true,
        },
        steps: [
          { kind: `markReady` },
          { kind: `fail` },
          { kind: `markReady` },
          { kind: `insert`, team: `a` },
        ],
        last: { kind: `cleanup` },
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
const isCleanedUpRead = (seen: Read) => seen.status === `cleaned-up`
const withRows = (rows: RowsSeen) => (seen: Read) => ({ ...seen, rows })
const ROW_A = `{"id":"r00","team":"a"}`
const healthNodeOf = (seen: Read) => {
  const health = seen.health as Exclude<HealthSeen, `undefined`>
  const node = health.node as Exclude<
    Exclude<HealthSeen, `undefined`>[`node`],
    `missing`
  >
  // The calibrations corrupt a node whose clean read shows a failure reason.
  const reason = node.failureReason as Exclude<
    ProblemSeen,
    null | typeof OMITTED
  >
  return { health, node, reason }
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
      name: `a rejected input is reported with another value`,
      law: `lifecycle`,
      history: { constructed: REJECTED },
      corrupt: corruptAt<RejectedSeen>(`step 1`, (seen) => ({
        ...seen,
        reported: `another value`,
      })),
    },
    // Solid's wrapper shape with the wrong cause, a TypeError with no cause
    // (what a `undefined` check mistakes for a rejection), and no report at
    // all are wrong under every adapter's rule.
    {
      name: `a rejected input is reported with an Error caused by another value`,
      law: `lifecycle`,
      history: { constructed: REJECTED },
      corrupt: corruptAt<RejectedSeen>(`step 1`, (seen) => ({
        ...seen,
        reported: { error: `caused by another value` },
      })),
    },
    {
      name: `a rejected input is reported with an Error that has no cause`,
      law: `lifecycle`,
      history: { constructed: REJECTED_UNREAD },
      corrupt: corruptAt<RejectedSeen>(`step 0`, (seen) => ({
        ...seen,
        reported: { error: `with no cause` },
      })),
    },
    {
      name: `a rejected input is never reported`,
      law: `lifecycle`,
      history: { constructed: REJECTED },
      corrupt: corruptAt<RejectedSeen>(`step 1`, (seen) => ({
        ...seen,
        reported: `nothing`,
      })),
    },
    {
      name: `a reload leaves a live query created after a failure at error`,
      law: `lifecycle`,
      history: { constructed: RELOAD_LATE },
      corrupt: atRead(`step 3`, (seen) => ({ ...seen, status: `error` })),
    },
    {
      name: `a cleaned-up Collection keeps its last status`,
      law: `lifecycle`,
      history: { constructed: SUPPLIED_FAILS },
      corrupt: firstWhere(isCleanedUpRead, (seen) => ({
        ...seen,
        status: `error`,
      })),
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
      corrupt: firstWhere(isCleanedUpRead, (seen) => ({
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
      corrupt: atRead(
        `step 0`,
        withRows({ data: [], state: [], collection: `a Collection` }),
      ),
    },
    {
      name: `a failed first load drops its rows`,
      law: `rows`,
      history: { constructed: FAILED_HOLDING_ROWS },
      corrupt: atRead(`step 0`, (seen) => ({
        ...seen,
        rows: {
          data: threwData((seen.rows as { data: DataSeen }).data)
            ? { threw: `failed` }
            : [],
          state: [],
          collection: `a Collection`,
        },
      })),
    },
    {
      name: `a disabled query shows empty rows`,
      law: `rows`,
      history: { constructed: EXPLICIT_DISABLED },
      corrupt: atRead(
        `mount`,
        withRows({ data: [], state: [], collection: `undefined` }),
      ),
    },
    {
      name: `a disabled query exposes a null collection`,
      law: `rows`,
      history: { constructed: EXPLICIT_DISABLED },
      corrupt: atRead(
        `mount`,
        withRows({ data: `undefined`, state: `undefined`, collection: `null` }),
      ),
    },
    {
      name: `a supplied binding shows another Collection`,
      law: `rows`,
      history: { constructed: SUPPLIED_FAILS },
      corrupt: atRead(`mount`, (seen) => ({
        ...seen,
        rows: { ...seen.rows, collection: `a Collection` },
      })),
    },
    {
      name: `a cleaned-up supplied Collection keeps its rows`,
      law: `rows`,
      history: { constructed: SUPPLIED_FAILS },
      corrupt: firstWhere(
        isCleanedUpRead,
        withRows({
          data: [ROW_A],
          state: [`r00=${ROW_A}`],
          collection: `the supplied Collection`,
        }),
      ),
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
      corrupt: atRead(
        `step 1`,
        withRows({
          data: { one: `{"id":"r99","team":"b"}` },
          state: [],
          collection: `a Collection`,
        }),
      ),
    },
    {
      name: `an enabled read shows the disabled query's rows`,
      law: `rows`,
      history: { constructed: TOGGLES },
      corrupt: atRead(
        `step 0 read`,
        withRows({
          data: `undefined`,
          state: `undefined`,
          collection: `undefined`,
        }),
      ),
    },
    {
      name: `a published turn shows ready with no rows`,
      law: `rows`,
      history: { constructed: TOGGLES },
      corrupt: atRead(`step 0`, (seen) => ({
        ...seen,
        turns: [
          ...(seen.turns ?? []),
          { status: `ready`, data: [], state: [] },
        ],
      })),
    },
    {
      name: `the last value published for a toggle is the state before it`,
      law: `rows`,
      history: { constructed: TOGGLES },
      corrupt: atRead(`step 0`, (seen) => ({
        ...seen,
        turns: [
          ...(seen.turns ?? []),
          { status: `disabled`, data: `undefined`, state: `undefined` },
        ],
      })),
    },
    {
      name: `a toggle publishes nothing`,
      law: `rows`,
      history: { constructed: TOGGLES },
      corrupt: atRead(`step 0`, (seen) => ({ ...seen, turns: [] })),
    },
    {
      name: `a pooled query created after a failure stays empty after a reload`,
      law: `rows`,
      history: { constructed: RELOAD_LATE_POOLED },
      corrupt: atRead(`step 3`, (seen) => ({
        ...seen,
        rows: { ...seen.rows, data: [], state: [] },
      })),
    },
    {
      name: `a pooled live query at error takes a write`,
      law: `rows`,
      history: { constructed: POOLED_HELD_AT_FAILURE },
      corrupt: atRead(`step 1`, (seen) => ({
        ...seen,
        rows: {
          ...seen.rows,
          data: threwData((seen.rows as { data: DataSeen }).data)
            ? (seen.rows as { data: DataSeen }).data
            : [ROW_A, `{"id":"r02","team":"a"}`],
          state: [`r00=${ROW_A}`, `r02={"id":"r02","team":"a"}`],
        },
      })),
    },
    {
      name: `a write after a failed first load does not apply`,
      law: `rows`,
      history: { constructed: SUPPLIED_RELOAD },
      corrupt: atRead(`step 1`, (seen) => ({
        ...seen,
        rows: {
          ...seen.rows,
          data: threwData((seen.rows as { data: DataSeen }).data)
            ? { threw: `failed` }
            : [ROW_A],
          state: [`r00=${ROW_A}`],
        },
      })),
    },
    {
      name: `an on-demand query misses a write after its source is ready`,
      law: `rows`,
      history: { constructed: ON_DEMAND_READY },
      corrupt: atRead(`step 2`, (seen) => ({
        ...seen,
        rows: { ...seen.rows, data: [ROW_A], state: [`r00=${ROW_A}`] },
      })),
    },
    {
      name: `a live query created after a crash shows the source's rows`,
      law: `rows`,
      history: { constructed: LATE_AFTER_CRASH },
      corrupt: atRead(`step 2`, (seen) => ({
        ...seen,
        rows: {
          ...seen.rows,
          data: threwData((seen.rows as { data: DataSeen }).data)
            ? (seen.rows as { data: DataSeen }).data
            : [ROW_A],
          state: [`r00=${ROW_A}`],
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
        const { health, node, reason } = healthNodeOf(seen)
        return {
          ...seen,
          health: {
            ...health,
            node: {
              ...node,
              failureReason: { ...reason, cause: `another value` },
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
        const { health, node, reason } = healthNodeOf(seen)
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
      name: `the root shows its source's error once the query is ready`,
      law: `health`,
      history: { constructed: REPORTS },
      corrupt: atRead(`step 7`, (seen) => ({
        ...seen,
        health: { ...(seen.health as object), rootError: MESSAGES.fail },
      })),
    },
    {
      name: `a report after fail returns`,
      law: `health`,
      history: { constructed: REPORTS },
      corrupt: corruptAt(`step 9 report`, () => ({ threw: false })),
    },
    {
      name: `a report before readiness returns`,
      law: `health`,
      history: { constructed: REPORT_BEFORE_READY },
      corrupt: corruptAt(`step 0 report`, () => ({ threw: false })),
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

// A read before a flush exists only for a driver whose fields read
// synchronously: a hook that shows a status or rows its Collection does not
// hold, as a cached snapshot does.
const mirrorCalibrations: Partial<
  Record<StatusLaw, Array<Calibration<StatusHistory, StatusPlan>>>
> = {
  lifecycle: [
    {
      name: `a read during an input change misses its Collection's readiness`,
      law: `lifecycle`,
      history: { constructed: DURING_READY },
      corrupt: atRead(`step 1 now`, (seen) => ({
        ...seen,
        status: seen.status === `ready` ? `loading` : `ready`,
      })),
    },
    {
      name: `a read before the flush shows a status its Collection does not`,
      law: `lifecycle`,
      history: { constructed: ROWS_BEFORE_READINESS },
      corrupt: atRead(`step 0 now`, (seen) => ({
        ...seen,
        status: seen.status === `ready` ? `loading` : `ready`,
      })),
    },
  ],
  rows: [
    {
      name: `a read before the flush misses its Collection's rows`,
      law: `rows`,
      history: { constructed: ROWS_BEFORE_READINESS },
      corrupt: atRead(`step 0 now`, (seen) => ({
        ...seen,
        rows: { ...seen.rows, data: [], state: [] },
      })),
    },
  ],
}

// The error surface's calibrations depend on the driver: a throw-surface read
// that returns rows at a failure before readiness, or throws after it; a
// flag-surface read that throws.
function surfaceCalibrations(
  errorSurface: LiveQueryDriver[`errorSurface`],
): Array<Calibration<StatusHistory, StatusPlan>> {
  const withData = (data: DataSeen) => (seen: Read) => ({
    ...seen,
    rows: { ...seen.rows, data },
  })
  return errorSurface === `throw`
    ? [
        {
          name: `a failed result that was never ready returns its rows`,
          law: `rows`,
          history: { constructed: FAILED_HOLDING_ROWS },
          corrupt: atRead(`step 0`, withData([ROW_A])),
        },
        {
          name: `a crash after readiness throws from data`,
          law: `rows`,
          history: { constructed: REPORT_BEFORE_READY },
          corrupt: atRead(`step 2`, withData({ threw: `crashed` })),
        },
        {
          name: `a crash in the update that made it ready throws from data`,
          law: `rows`,
          history: { constructed: READY_CRASH },
          corrupt: atRead(`step 0`, withData({ threw: `crashed` })),
        },
      ]
    : [
        {
          name: `reading a failed result throws`,
          law: `rows`,
          history: { constructed: FAILED_HOLDING_ROWS },
          corrupt: atRead(`step 0`, withData({ threw: `failed` })),
        },
      ]
}

// Two wrong bindings are wrong values the hook returns, not wrong records, so
// they are the real driver with each mounted handle's reads edited: they
// check the driver's projection as well as the comparison.
type HandleEdits = {
  rows?: (
    raw: ReturnType<LiveQueryHandle[`rows`]>,
  ) => ReturnType<LiveQueryHandle[`rows`]>
  surface?: (
    surface: ReturnType<LiveQueryHandle[`statusSurface`]>,
  ) => ReturnType<LiveQueryHandle[`statusSurface`]>
}
function editedDriver(
  driver: LiveQueryDriver,
  edits: HandleEdits,
): LiveQueryDriver {
  const wrap = <H extends LiveQueryHandle>(handle: H): H =>
    new Proxy(handle, {
      get(target, key, receiver) {
        if (key === `rows` && edits.rows) {
          const { rows } = edits
          return () => rows(target.rows())
        }
        if (key === `statusSurface` && edits.surface) {
          const { surface } = edits
          return () => surface(target.statusSurface())
        }
        return Reflect.get(target, key, receiver)
      },
    })
  return new Proxy(driver, {
    get(target, key, receiver) {
      const value: unknown = Reflect.get(target, key, receiver)
      if (typeof value !== `function` || typeof key !== `string`) return value
      if (key === `mountWithSetupRead`)
        return (
          mount: () => LiveQueryHandle,
          atSetup: (handle: LiveQueryHandle) => void,
        ) =>
          target.mountWithSetupRead!(mount, (handle) => atSetup(wrap(handle)))
      if (key.startsWith(`mount`))
        return (...args: Array<unknown>) =>
          wrap((value as (...a: Array<unknown>) => LiveQueryHandle)(...args))
      return value
    },
  })
}
/** The tree with each null problem field left out, one copy per tree. */
function treeOmittingNull(): (tree: unknown) => unknown {
  const copies = new WeakMap<object, unknown>()
  const omit = (node: unknown): unknown => {
    if (typeof node !== `object` || node === null) return node
    const { error, failureReason, sources, ...rest } = node as {
      error?: unknown
      failureReason?: unknown
      sources?: Array<unknown>
    }
    return {
      ...rest,
      ...(error !== null && { error }),
      ...(failureReason !== null && { failureReason }),
      ...(sources && { sources: sources.map(omit) }),
    }
  }
  return (tree) => {
    if (typeof tree !== `object` || tree === null) return tree
    if (!copies.has(tree)) copies.set(tree, omit(tree))
    return copies.get(tree)
  }
}
// A driver whose rule keeps the last snapshot after a rejected input owes a
// status and flags there that do not throw and show the last one.
const rejectedCalibrations: Partial<
  Record<StatusLaw, Array<Calibration<StatusHistory, StatusPlan>>>
> = {
  lifecycle: [
    {
      name: `a status read after a rejected input throws`,
      law: `lifecycle`,
      history: { constructed: REJECTED_UNREAD },
      corrupt: corruptAt<RejectedSeen>(`step 0`, (seen) => ({
        ...seen,
        threw: `rejected`,
      })),
    },
    {
      name: `a rejected input reads as loading`,
      law: `lifecycle`,
      history: { constructed: REJECTED },
      corrupt: corruptAt<RejectedSeen>(`step 1`, (seen) => ({
        ...seen,
        status: `loading`,
      })),
    },
  ],
  flags: [
    {
      name: `a flag after a rejected input disagrees with its status`,
      law: `flags`,
      history: { constructed: REJECTED },
      corrupt: corruptAt<RejectedSeen>(`step 1`, (seen) =>
        `flags` in seen
          ? { ...seen, flags: { ...seen.flags, isReady: !seen.flags.isReady } }
          : seen,
      ),
    },
  ],
}
function driverCalibrations(
  driver: LiveQueryDriver,
  law: StatusLaw,
): Array<Calibration<StatusHistory, StatusPlan>> {
  if (law === `rows`)
    return [
      {
        name: `an empty state is an array, not a keyed map`,
        law: `rows`,
        history: { constructed: READY_EMPTY },
        driver: statusDriver(
          editedDriver(driver, {
            rows: (raw) =>
              isKeyedMap(raw.state) && [...raw.state.entries()].length === 0
                ? { ...raw, state: [] }
                : raw,
          }),
        ),
      },
    ]
  // An adapter whose framework does not wrap the thrown value owes that
  // value itself, so the wrapper Solid may report is wrong there.
  if (law === `lifecycle`)
    return driver.rejectionReport === undefined
      ? [
          {
            name: `a rejected input is reported with an Error caused by it`,
            law: `lifecycle`,
            history: { constructed: REJECTED },
            corrupt: corruptAt<RejectedSeen>(`step 1`, (seen) => ({
              ...seen,
              reported: { error: `caused by the thrown value` },
            })),
          },
        ]
      : []
  if (law === `health`) {
    const omitNull = treeOmittingNull()
    return [
      {
        name: `the health tree leaves out a null problem field`,
        law: `health`,
        history: { constructed: REPORTS },
        driver: statusDriver(
          editedDriver(driver, {
            surface: (surface) => ({
              ...surface,
              health: omitNull(surface.health) as typeof surface.health,
            }),
          }),
        ),
      },
    ]
  }
  return []
}

// ---------------------------------------------------------------------------
// Laws and registration
// ---------------------------------------------------------------------------

type StatusLaw = `lifecycle` | `flags` | `rows` | `health`
const AUTHORITY = `docs/guides/error-handling.md (Status table; "Two rules make status predictable"; the health tree; the sync adapter calls, including "markReady after the run is ready, or after its fail, does nothing"); packages/db/src/query/live/ARCHITECTURE.md laws 10, 16 and 17; error-surface RULES R6; docs/guides/live-queries.md (disabled list, startSync, pooling: "Results are the same with or without pooling."); the sync-errors-after-readiness scenario that commit 3d1dc8f19 removed from packages/db/tests/conformance/suite.ts, which this oracle replaced (suite.ts itself is deleted). Decisions by Kyle Mathews (GitHub KyleAMathews): isEnabled is a field of every adapter (2026-12-10); every read shows the true status, not only the settled read; a disabled query's data, state and collection are undefined in every adapter; a source's delivered rows stay at error and crashed for the bindings that held them; a live query created after its source failed, pooled or not, shows its status with no rows, since nothing reloads the source (2026-12-14); a driver whose errorSurface is throw throws from data for its error boundary only while the binding was never ready, that is at error or crashed before its live query or supplied Collection was ever ready, and after it was ready a failure keeps the rows readable (decision 11, 2026-12-15); rows a sync adapter writes after its own fail() after readiness still apply (decision 12, 2026-12-15); reload() recovery is in the grammar, and a pooled view created over a failed source holds no rows only until its source loads again (decision 13, 2026-12-15); an input change publishes at least once, and its last published value is the settled state, recorded only from the framework's own publications (decision 14, 2026-12-15); after a rejected input Vue's reads show the last good snapshot (decision 15, 2026-12-15); a rejected input is reported with the value its callback threw, undefined included (decision 19, 2026-12-16); only on Solid, whose runtime (solid-js 1.9 castError) wraps a thrown value that is not an Error as new Error(typeof err === "string" ? err : "Unknown error", { cause: err }) before a computation or error boundary sees it, the report may instead be an Error whose cause is exactly that value (decision 19's Solid amendment, 2026-12-16); a read after unmount returns the last snapshot and builds and subscribes nothing (decision 16, 2026-12-15); a sync run's writes after its own fail() apply before readiness too (decision 17, 2026-12-15); a live query at error, pooled or not, keeps the rows it held and takes no later write (decision 18, 2026-12-15); Solid 2 holds every signal write until it flushes, so no read within a tick sees a change before then, and its reads are judged after its flush, where its state changes, as a render-based hook's are after its render (2026-12-17).`
const laws: Record<
  StatusLaw,
  {
    statement: string
    check: (
      driver: LiveQueryDriver,
    ) => (
      plan: StatusPlan,
      trace: ReadonlyArray<Observation>,
      expected: StatusExpected,
    ) => Verdict
  }
> = {
  lifecycle: {
    statement: `At every read of a binding, status is disabled for a disabled input; for a supplied source Collection, that Collection's status; and for a live query, pooled or not, crashed once its source crashed, else ready once its eager source was ready or its on-demand request settled, else error when its source failed its first load, else loading; a cleaned-up supplied Collection reads cleaned-up, and a supplied live query not started at creation may read idle before the binding settles; after a reload() of the binding's Collection that follows its source's stopped run, every binding is ready again. At a read right after a synchronous step, before any flush, including a step that runs after an input change and before its flush, a binding whose fields read synchronously shows its Collection's status then, or disabled when it has no Collection. After a rejected input, every adapter reports the rejection first with the value its query callback threw, whatever it is, undefined included, or, only for a driver whose framework's runtime wraps a thrown value that is not an Error (Solid), with that wrapper: an Error whose cause is exactly the value; and a binding whose adapter's rule keeps the last snapshot reads the status it showed before the rejection, and the read does not throw. A source that crashes at startup throws from startup.`,
    check: checkLifecycle,
  },
  flags: {
    statement: `At every read of a binding, isLoading, isReady, isIdle, isLoadingError, isCrashed and isCleanedUp are each true exactly when status is their row of the Status table, isReady is also true while disabled, isSyncError is true exactly when status is ready and the health tree has errors, and isEnabled is true for every status but disabled; after a rejected input, a binding whose adapter's rule keeps the last snapshot reads flags that do not throw and agree with that status.`,
    check: checkFlags,
  },
  rows: {
    statement: `At every read of a binding, data and state hold the rows its source delivered that its query selects, keyed by row, while loading, once ready, and after a failure or a crash, including a write the sync adapter makes after its fail(); a findOne binding holds one of them; a live query created after its source failed, pooled or not, holds none until a reload() of its Collection loads the source again, and a cleaned-up supplied Collection holds none; a supplied source holds a write its sync adapter makes after its own fail() before readiness, and a live query at error, pooled or not, keeps the rows it held and takes no such write; a disabled binding's data, state and collection are undefined; collection is the supplied Collection for a supplied input and a Collection otherwise. At a read right after a synchronous step, before any flush, a binding whose fields read synchronously holds its Collection's rows then. A reactive binding publishes at least once for an input change; every value it publishes then is its state before the change, its state after it (or after the change and before a step that ran while it was pending), or a load with no rows, and the last value it publishes is its settled state. A driver whose errorSurface is throw throws from data exactly at error or crashed while the binding's live query or supplied Collection was never ready, including when it became ready and crashed in one framework update; every other data read returns.`,
    check: checkRows,
  },
  health: {
    statement: `At every settled read of an enabled binding, the source's node shows the problem its sync adapter reported, with each reported value: reportError adds its failure unless listed, oldest first; reportHealthy() clears them and reportHealthy(error) removes that failure; fail() and a crash are the node's error; once the query is ready its root error stays null; a disabled binding has no health tree; the tree is the same object until its content changes; and a report before the first ready or after fail() throws, and one after a crash returns.`,
    check: checkHealth,
  },
}
const LIMITS = `One source of up to four rows on two teams and one binding that selects team a. An on-demand source starts loading and binds a non-reactive unpooled live query, and markReady is not generated while its request is pending, because law 10 does not say whether a source's readiness covers pending demand. A pool serves only an eager list query; a pooled binding's public Collection is judged only as an object, and it has no read before a flush, because reading any field of it materializes a live-query Collection. Reads before a flush are judged only for drivers whose fields read synchronously (Vue, Svelte, Angular), and against the binding's Collection, not the model; a published turn is judged only for a reactive input's toggle, and a source step runs between a parameter write and its flush only right after a toggle. The value a throw-surface read throws is not judged, only that it throws. Health is judged at settled reads, not after a cleanup, and the root error only once the query is ready. Nothing follows a cleanup or a rejected input. A reload() is generated only for an eager source whose sync run stopped and has not crashed, and its new run writes the rows the source holds; the crash step is a reload into a run that throws. A write after fail() before readiness is generated for every input; a live query at error keeps the rows it held. Decision 14 holds for an input change only: the Vue, Solid, Svelte and Angular drivers repeat the last value for a step that repeats the input, which the query identity oracle's source-ID reuse histories owe a publication (they replaced the suite's source-id-reuse scenario in commit 190c5cc70), and every toggle here changes the input. After a rejected input, the value the adapter reports it with is judged for every driver (the first of a rejected change, a rejected flush, and a status or data read that throws), and the status and flags only for a driver whose rule keeps the last snapshot (Vue, Solid); the other adapters throw the rejection from their reads, and Vue's rows and Solid's data are not judged there. Only a driver that declares rejectionReport (Solid) may report an Error whose cause is exactly the thrown value instead of the value, and that Error's message is not judged; the callback throws an Error, undefined or a plain object, never a string or another primitive. A framework update that holds two steps exists only for a driver that supplies one (Solid's synchronous run before its flush). Suspense and DbClient preloads stay with their owners; when a replaced Collection retires belongs to the binding retention oracle.`

export function registerStatusOracle(
  driver: LiveQueryDriver,
  { owns }: { owns: ReadonlyArray<string> },
): void {
  const id = driver.name.replace(/\W+/g, `-`).replace(/-$/, ``)
  // Reads before a flush are judged only for a driver whose fields read
  // synchronously, so only that driver declares and credits reaching them.
  // Ready and crashed in one framework update needs a driver that holds
  // both steps in one (`batch`); elsewhere the step is a crash after
  // readiness, which other histories cover.
  const judged = (state: string) =>
    (driver.synchronousReads || state !== READS_BEFORE_FLUSH) &&
    (driver.batch !== undefined ||
      state !== `ready then crash in one framework update`)
  const histories = {
    ...statusHistories,
    states: states.filter(judged),
    constructed: constructed.map((history) => ({
      ...history,
      enters: history.enters.filter(judged),
    })),
  }
  for (const law of Object.keys(laws) as Array<StatusLaw>)
    oracleProperty({
      id: `framework.${id}.status.${law}`,
      owns,
      law: {
        statement: laws[law].statement,
        authority: AUTHORITY,
        limits: LIMITS,
      },
      histories,
      resolve: resolveStatus,
      model: statusModel,
      reached: (_plan, _trace, expected) =>
        [...expected.reached].filter(judged),
      driver: statusDriver(driver),
      check: laws[law].check(driver),
      calibrations: [
        ...calibrationsFor[law],
        ...(driver.synchronousReads ? (mirrorCalibrations[law] ?? []) : []),
        ...(law === `rows` ? surfaceCalibrations(driver.errorSurface) : []),
        ...driverCalibrations(driver, law),
        ...(driver.rejectedInputReads === `last snapshot`
          ? (rejectedCalibrations[law] ?? [])
          : []),
      ],
      timeout: oracleRuns(120_000),
    })
}
