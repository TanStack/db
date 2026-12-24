import { fc } from '@fast-check/vitest'
import { createCollection } from '../src/collection/index.js'
import { createDeferred } from '../src/deferred.js'
import { Func, PropRef, Value } from '../src/query/ir.js'
import { differs, pass } from './oracle-property.js'
import { flushPromises } from './utils.js'
import {
  recordPublishedChanges,
  sortedChanges,
} from './collection-subscription-replay-support.js'
import type { Observation, Verdict } from './oracle-property.js'
import type {
  ReplayChange,
  ReplayRow,
} from './collection-subscription-replay-support.js'
import type { CollectionSubscription } from '../src/collection/subscription.js'
import type { LoadSubsetOptions, SyncConfig } from '../src/types.js'

/**
 * The reentry grammar, model, production driver, and check of the
 * `subscription-replay.reentry` property in
 * collection-subscription-replay-oracle.property.test.ts. That file states
 * the law; this module registers no tests.
 *
 * A history is a list of top-level steps on one raw subscription over two
 * demands, `one` and `two`: request or release a demand's snapshot, apply a
 * truncate, write or delete a source row, or settle a held acquisition. The
 * provider answers each demand's k-th acquisition attempt from the history's
 * load table: it may write the demand's row inside `loadSubset`, start a
 * newer truncate before returning, or settle an older obsolete acquisition of
 * the same demand, and then return `true`, hold a promise, or throw. An
 * ordinary acquisition, started by a request, may start that truncate too:
 * the truncate aborts it during its own call, and the replay it starts
 * acquires the demand again. An ordinary acquisition's load may instead abort
 * the caller's own request signal: the abort ends that load, its demand stays
 * a logical owner, and a later truncate replays it without acquiring it.
 * Three
 * hooks reenter production from its own callbacks: the subscriber callback
 * (start a truncate, or throw), an adapter unload (request a demand), and
 * the first `status:ready` event (request a demand). Every hook fires once,
 * at its first match.
 *
 * Legality lives in `resolveReentryHistory`, which runs the model and drops a
 * step or hook whose effect the contract leaves unstated: a request for an
 * active demand, a release of an inactive one, a settle with nothing held, a
 * subscriber throw outside a top-level source write, a load-table truncate
 * from an acquisition that then returns `true` or throws, a second truncate inside
 * one acquisition call, a load-table abort from a replay acquisition or after
 * a truncate inside the same call, and an unload hook on a lease whose
 * release point is not one of the two below.
 */

export const reentryDemandIds = [`one`, `two`] as const
type DemandIndex = 0 | 1

export type ReentryStep = {
  kind: `request` | `release` | `truncate` | `write` | `delete` | `settle`
  demand: DemandIndex
  value: number
  pick: number
  outcome: `resolve` | `reject`
}

export type ReentryLoad = {
  write: number | null
  result: `sync` | `pending` | `throw`
  hook: `none` | `truncate` | `settle-older` | `abort`
  hookOutcome: `resolve` | `reject`
}

export type ReentrySubscriberHook = {
  kind: `none` | `truncate` | `throw`
  demand: DemandIndex
  value: number
}

// `request` acquires the target demand from inside the unload. `delete`
// commits a source delete of the target demand's row there: the source, not
// predicate membership, decides what a release retains.
export type ReentryUnloadHook = {
  kind: `none` | `request` | `delete`
  demand: DemandIndex
  ordinal: number
  target: DemandIndex
}

export type ReentryReadyHook = {
  kind: `none` | `request`
  demand: DemandIndex
}

export type ReentryHistory = {
  steps: ReadonlyArray<ReentryStep>
  loads: readonly [ReadonlyArray<ReentryLoad>, ReadonlyArray<ReentryLoad>]
  subscriberHook: ReentrySubscriberHook
  unloadHook: ReentryUnloadHook
  readyHook: ReentryReadyHook
  // Demand `two` requests `id in ('one', 'two')` instead of `id = 'two'`, so
  // the two predicates overlap on row `one`.
  overlap: boolean
}

export const reentryLoadSlots = 4
const value = fc.integer({ min: 0, max: 3 })
const demand = fc.constantFrom<DemandIndex>(0, 1)
const outcome = fc.constantFrom(`resolve` as const, `reject` as const)

const loadArbitrary: fc.Arbitrary<ReentryLoad> = fc.record({
  write: fc.option(value, { nil: null }),
  result: fc.constantFrom(
    `sync` as const,
    `pending` as const,
    `throw` as const,
  ),
  hook: fc.constantFrom(
    `none` as const,
    `none` as const,
    `truncate` as const,
    `settle-older` as const,
    `abort` as const,
  ),
  hookOutcome: outcome,
})
const loadsArbitrary = fc.tuple(
  ...Array.from({ length: reentryLoadSlots }, () => loadArbitrary),
)

export const reentryHistoryArbitrary: fc.Arbitrary<ReentryHistory> = fc.record({
  steps: fc.array(
    fc.record({
      kind: fc.constantFrom(
        `request` as const,
        `request` as const,
        `release` as const,
        `truncate` as const,
        `truncate` as const,
        `write` as const,
        `delete` as const,
        `settle` as const,
        `settle` as const,
      ),
      demand,
      value,
      pick: fc.integer({ min: 0, max: 3 }),
      outcome,
    }),
    { minLength: 1, maxLength: 8 },
  ),
  loads: fc.tuple(loadsArbitrary, loadsArbitrary),
  subscriberHook: fc.record({
    kind: fc.constantFrom(
      `none` as const,
      `truncate` as const,
      `throw` as const,
    ),
    demand,
    value,
  }),
  unloadHook: fc.record({
    kind: fc.constantFrom(
      `none` as const,
      `request` as const,
      `delete` as const,
    ),
    demand,
    ordinal: fc.integer({ min: 0, max: reentryLoadSlots - 1 }),
    target: demand,
  }),
  readyHook: fc.record({
    kind: fc.constantFrom(`none` as const, `request` as const),
    demand,
  }),
  overlap: fc.boolean(),
})

// --- The model ------------------------------------------------------------
//
// One record per acquisition attempt. `obsolete` is the abort of the glossary:
// a truncate applied after the attempt started, or its demand's release, ends
// it for core, so its later outcome decides nothing and holds no readiness.

type Acquisition = {
  demand: DemandIndex
  ordinal: number
  replay: boolean
  status: `running` | `pending` | `resolved` | `failed`
  obsolete: boolean
  released: boolean
  // The caller aborted its demand's request signal; see `callerAborted`.
  callerAborted: boolean
  // How many truncates had applied when the attempt started.
  truncatesBefore: number
}

export type ReentryCheckpoint = {
  rows: Array<ReplayRow>
  source: Array<ReplayRow>
  status: string
  statusChanges: Array<string>
  batches: Array<Array<ReplayChange>>
  errors: Array<string>
  lastError: string | null
  thrown: string | null
  settlements: Array<{ load: string; aborted: boolean }>
  replacements: Array<string>
  loads: Array<number>
}

export type ReentryExpected = {
  steps: Array<ReentryCheckpoint>
  leases: Array<{ load: string; truncatesBefore: number; unloads: number }>
}

export const loadLabel = (demandIndex: DemandIndex, ordinal: number) =>
  `${reentryDemandIds[demandIndex]}#${ordinal}`
export const listenerFailureLabel = `subscriber`
const defaultLoad: ReentryLoad = {
  write: null,
  result: `sync`,
  hook: `none`,
  hookOutcome: `resolve`,
}
export function reentryLoadFor(
  history: ReentryHistory,
  demandIndex: DemandIndex,
  ordinal: number,
): ReentryLoad {
  return history.loads[demandIndex][ordinal] ?? defaultLoad
}

class Illegal extends Error {}

// The order in which one truncate starts its demands' replays is free, so a
// settle step picks among held acquisitions in label order.
export function byLoadLabel<T extends { demand: number; ordinal: number }>(
  left: T,
  right: T,
): number {
  return left.demand - right.demand || left.ordinal - right.ordinal
}

type Simulation = {
  expected: ReentryExpected
  dropped: Set<number>
  disabled: Set<`subscriber` | `unload` | `ready`>
  choicePoints: number
}

/**
 * Run the model. In `legalize` mode an illegal step is dropped and an illegal
 * hook is disabled; otherwise either one throws, because a resolved plan is
 * already legal.
 */
function simulate(
  history: ReentryHistory,
  legalize: boolean,
  choices: ReadonlyArray<number>,
): Simulation {
  // The order in which one truncate starts its demands' replays is free
  // (transaction-partition law above). Each truncate that replays both
  // demands is a choice point; `choices` picks its order.
  let choicePoints = 0
  const dropped = new Set<number>()
  const disabled = new Set<`subscriber` | `unload` | `ready`>()
  const rows = new Map<DemandIndex, number>()
  const active = [false, false]
  // A demand whose caller aborted its request signal stays a logical owner
  // until its release (lifecycle grammar header: "abort cancels the owner's
  // current acquisition attempt but does not retire the owner"), so a truncate
  // still replays it, but acquires it no more.
  const callerAborted = [false, false]
  const acquisitions: Array<Acquisition> = []
  const ordinals = [0, 0]
  let status = `ready`
  let lastError: string | null = null
  // A newer replay attempt supersedes the previous one, and its failure.
  let attemptFailure: string | null = null
  let attemptFailures = 0
  let replacementJudged = true
  let replacementPending = false
  let generation = 0
  let truncates = 0
  // Acquisitions whose loadSubset call is running, and the truncates applied
  // inside the outermost one.
  let loadDepth = 0
  let truncatesInLoad = 0
  let stepStart = 0
  let startingReplay = 0
  // One record per pending truncate replacement promise. `judged` is false
  // where the contract leaves its settlement open: an ordinary acquisition
  // failed while it was pending, or its attempt failed while a sibling was
  // still held, or two of its loads failed in an order that is free.
  const trackers: Array<{ state: string; judged: boolean }> = []
  const fired = { subscriber: false, unload: false, ready: false }
  let context: `top-write` | `other` = `other`
  let checkpoint = emptyCheckpoint()

  function emptyCheckpoint(): ReentryCheckpoint {
    return {
      rows: [],
      source: [],
      status,
      statusChanges: [],
      batches: [],
      errors: [],
      lastError,
      thrown: null,
      settlements: [],
      replacements: [],
      loads: [],
    }
  }

  const illegal = (hook?: `subscriber` | `unload` | `ready`) => {
    if (!legalize) throw new Error(`the resolved reentry plan is not legal`)
    if (hook) disabled.add(hook)
    else throw new Illegal()
  }
  const hookEnabled = (hook: `subscriber` | `unload` | `ready`) =>
    !fired[hook] && !disabled.has(hook)

  // Every applied sync transaction publishes its effect on rows as one raw
  // batch (2026-10-30 raw Collection publication decision).
  function applyTransaction(next: Map<DemandIndex, number>): void {
    const batch: Array<ReplayChange> = []
    for (const [index, previous] of rows) {
      const id = reentryDemandIds[index]
      const current = next.get(index)
      if (current === undefined)
        batch.push({ type: `delete`, key: id, value: { id, value: previous } })
      else if (current !== previous)
        batch.push({
          type: `update`,
          key: id,
          value: { id, value: current },
          previousValue: { id, value: previous },
        })
    }
    for (const [index, current] of next) {
      const id = reentryDemandIds[index]
      if (!rows.has(index))
        batch.push({ type: `insert`, key: id, value: { id, value: current } })
    }
    rows.clear()
    for (const [index, current] of next) rows.set(index, current)
    if (batch.length === 0) return
    checkpoint.batches.push(sortedChanges(batch))
    const hook = history.subscriberHook
    if (hook.kind === `none` || !hookEnabled(`subscriber`)) return
    const id = reentryDemandIds[hook.demand]
    const matched = batch.some(
      (change) =>
        change.type !== `delete` &&
        change.key === id &&
        change.value.value === hook.value,
    )
    if (!matched) return
    if (hook.kind === `throw` && context !== `top-write`) {
      illegal(`subscriber`)
      return
    }
    fired.subscriber = true
    if (hook.kind === `throw`) checkpoint.thrown = listenerFailureLabel
    else truncate()
  }

  function writeRow(index: DemandIndex, written: number): void {
    const next = new Map(rows)
    next.set(index, written)
    applyTransaction(next)
  }

  function startAttempt(index: DemandIndex, replay: boolean): void {
    const ordinal = ordinals[index]!++
    const acquisition: Acquisition = {
      demand: index,
      ordinal,
      replay,
      status: `running`,
      obsolete: false,
      released: false,
      callerAborted: false,
      truncatesBefore: truncates,
    }
    acquisitions.push(acquisition)
    const load = reentryLoadFor(history, index, ordinal)
    const outer = context
    context = `other`
    loadDepth++
    if (load.write !== null) writeRow(index, load.write)
    if (load.hook === `truncate`) {
      // An acquisition, replay or ordinary, that starts a newer truncate
      // before returning is aborted by it: it neither satisfies nor blocks
      // readiness, and the truncate's replacement takes over the hold
      // (progressive-source-readiness P3). The grammar gives it a held
      // promise, which may never settle.
      if (load.result !== `pending`) {
        if (legalize) throw new Illegal()
        throw new Error(`illegal acquisition truncate`)
      }
      truncate()
    } else if (load.hook === `settle-older`) {
      // The provider completes the obsolete waiter when its replacement
      // registers; settling a current waiter here is outside the grammar.
      // When a nested truncate starts its replay is free, so the waiter must
      // have been held before this top-level step began.
      const older = acquisitions.find(
        (candidate) =>
          candidate.demand === index &&
          candidate !== acquisition &&
          candidate.status === `pending`,
      )
      if (!older?.obsolete || acquisitions.indexOf(older) >= stepStart) {
        if (legalize) throw new Illegal()
        throw new Error(`illegal older settlement`)
      }
      settle(older, load.hookOutcome)
    } else if (load.hook === `abort`) {
      // The caller aborts its own request during the ordinary acquisition's
      // call. The abort ends the load (glossary, "abort"): it neither
      // satisfies nor blocks readiness, and its settlement reports nothing
      // (progressive-source-readiness P3). A replay acquisition, or one that
      // a truncate already interrupted in this call, is outside the grammar.
      if (replay || truncatesInLoad > 0) {
        if (legalize) throw new Illegal()
        throw new Error(`illegal acquisition abort`)
      }
      acquisition.obsolete = true
      acquisition.callerAborted = true
      callerAborted[index] = true
    }
    context = outer
    if (--loadDepth === 0) truncatesInLoad = 0
    if (load.result === `sync`) acquisition.status = `resolved`
    else if (load.result === `pending`) acquisition.status = `pending`
    else {
      // A synchronous throw is a rejection (glossary, acquisition attempt),
      // so the attempt loads until its rejection settles it.
      acquisition.status = `failed`
      if (!acquisition.obsolete) {
        setStatus(`loadingSubset`)
        fail(loadLabel(index, ordinal), replay)
      }
    }
    recompute()
  }

  function fail(label: string, replay: boolean): void {
    lastError = label
    checkpoint.errors.push(label)
    if (replay) {
      attemptFailure = label
      attemptFailures++
    } else if (replacementPending) replacementJudged = false
  }

  // Acquisition release aborts the lease's signal and gives the adapter one
  // unload opportunity (glossary). Two release points are certain: a demand's
  // release releases each of its leases, and a truncate replay releases each
  // active demand's resolved leases before its replacement attempt starts.
  function releaseLease(acquisition: Acquisition): void {
    acquisition.released = true
    const hook = history.unloadHook
    if (
      hook.kind === `none` ||
      !hookEnabled(`unload`) ||
      hook.demand !== acquisition.demand ||
      hook.ordinal !== acquisition.ordinal
    )
      return
    // The release point of a caller-aborted lease is not stated.
    if (
      acquisition.status === `failed` ||
      acquisition.callerAborted ||
      (hook.kind === `request` && active[hook.target])
    ) {
      illegal(`unload`)
      return
    }
    fired.unload = true
    if (hook.kind === `request`) {
      request(hook.target)
      return
    }
    // The unload's delete is an applied sync transaction like any other.
    if (!rows.has(hook.target)) return
    const next = new Map(rows)
    next.delete(hook.target)
    const outer = context
    context = `other`
    applyTransaction(next)
    context = outer
  }

  function request(index: DemandIndex): void {
    active[index] = true
    startAttempt(index, false)
  }

  function truncate(): void {
    // A replay starts its acquisitions after the call that applied its
    // truncate returns, so a second truncate inside one acquisition call
    // may supersede it before it starts. Whether it starts is not stated.
    if (loadDepth > 0 && truncatesInLoad++ > 0) {
      if (legalize) throw new Illegal()
      throw new Error(`illegal second truncate inside one acquisition`)
    }
    truncates++
    applyTransaction(new Map())
    attemptFailure = null
    attemptFailures = 0
    for (const acquisition of acquisitions) {
      if (acquisition.status === `running` || acquisition.status === `pending`)
        acquisition.obsolete = true
      // The release point of a held or failed lease after a truncate is not
      // stated, nor that of a lease whose call the truncate interrupts.
      if (
        (acquisition.status !== `resolved` || acquisition.callerAborted) &&
        !acquisition.released &&
        history.unloadHook.kind !== `none` &&
        history.unloadHook.demand === acquisition.demand &&
        history.unloadHook.ordinal === acquisition.ordinal &&
        hookEnabled(`unload`)
      )
        illegal(`unload`)
    }
    const replayed = ([0, 1] as const).filter((index) => active[index])
    if (replayed.length === 2 && (choices[choicePoints++] ?? 0) === 1)
      replayed.reverse()
    if (replayed.length > 0) {
      // The replacement keeps the subscription loading until it completes,
      // even when every replay acquisition then returns synchronously.
      if (!replacementPending) replacementJudged = true
      replacementPending = true
      setStatus(`loadingSubset`)
    }
    const replayGeneration = ++generation
    startingReplay++
    for (const index of replayed) {
      // A newer truncate supersedes this replay: it starts no further
      // acquisition for it.
      if (generation !== replayGeneration) break
      for (const acquisition of [...acquisitions])
        if (
          acquisition.demand === index &&
          acquisition.status === `resolved` &&
          !acquisition.released
        )
          releaseLease(acquisition)
      // Logical owners queue replay setup; live owners start acquisitions
      // (lifecycle grammar, `startReplay`).
      if (!callerAborted[index]) startAttempt(index, true)
    }
    startingReplay--
    recompute()
  }

  function release(index: DemandIndex): void {
    active[index] = false
    callerAborted[index] = false
    // A hook may acquire again during the release; that attempt is new.
    for (const acquisition of [...acquisitions]) {
      if (acquisition.demand !== index || acquisition.released) continue
      if (acquisition.status === `running` || acquisition.status === `pending`)
        acquisition.obsolete = true
      releaseLease(acquisition)
    }
    recompute()
  }

  function settle(
    acquisition: Acquisition,
    settledAs: `resolve` | `reject`,
  ): void {
    checkpoint.settlements.push({
      load: loadLabel(acquisition.demand, acquisition.ordinal),
      aborted: acquisition.obsolete,
    })
    acquisition.status = settledAs === `resolve` ? `resolved` : `failed`
    if (!acquisition.obsolete && settledAs === `reject`)
      fail(
        loadLabel(acquisition.demand, acquisition.ordinal),
        acquisition.replay,
      )
    recompute()
  }

  // Readiness waits only for current held acquisitions. When none remains,
  // the pending truncate replacement settles: it rejects with the current
  // attempt's reported failure and fulfills otherwise.
  function setStatus(next: string): void {
    if (next === status) return
    status = next
    checkpoint.statusChanges.push(next)
  }

  function recompute(): void {
    // An attempt holds readiness while its own call runs: status is
    // recomputed when the outermost call returns.
    if (startingReplay > 0 || loadDepth > 0) return
    const loading = acquisitions.some(
      (acquisition) =>
        acquisition.status === `pending` && !acquisition.obsolete,
    )
    const previous = status
    setStatus(loading ? `loadingSubset` : `ready`)
    if (loading) return
    if (replacementPending) {
      replacementPending = false
      const tracker = trackers.at(-1)
      if (tracker?.state === `pending`) {
        tracker.state =
          attemptFailure === null ? `fulfilled` : `rejected:${attemptFailure}`
        tracker.judged = replacementJudged && attemptFailures < 2
      }
    }
    if (previous === `ready`) return
    const hook = history.readyHook
    if (hook.kind === `none` || !hookEnabled(`ready`)) return
    if (
      active[hook.demand] ||
      reentryLoadFor(history, hook.demand, ordinals[hook.demand]!).result !==
        `sync`
    ) {
      illegal(`ready`)
      return
    }
    fired.ready = true
    request(hook.demand)
  }

  // The driver tracks each pending replacement promise after a top-level
  // step; one that settles within its step is never seen.
  function trackReplacement(): void {
    if (!replacementPending) return
    if (attemptFailure !== null) replacementJudged = false
    if (trackers.at(-1)?.state !== `pending`)
      trackers.push({ state: `pending`, judged: replacementJudged })
    trackers.at(-1)!.judged = replacementJudged
  }

  const steps: Array<ReentryCheckpoint> = []
  for (const [stepIndex, step] of history.steps.entries()) {
    const snapshot = legalize ? cloneState() : undefined
    checkpoint = emptyCheckpoint()
    stepStart = acquisitions.length
    try {
      runStep(step)
    } catch (error) {
      if (!(error instanceof Illegal) || !snapshot) throw error
      restoreState(snapshot)
      dropped.add(stepIndex)
      continue
    }
    trackReplacement()
    const sortedRowsOf = () =>
      [...rows]
        .map(([index, current]) => ({
          id: reentryDemandIds[index],
          value: current,
        }))
        .sort((left, right) => left.id.localeCompare(right.id))
    steps.push({
      ...checkpoint,
      rows: sortedRowsOf(),
      source: sortedRowsOf(),
      status,
      lastError,
      replacements: trackers.map(({ state, judged }) =>
        judged ? state : `open`,
      ),
      loads: [...ordinals],
    })
  }

  // Unsubscribe releases every remaining lease; a hook there would reenter
  // a closed subscription.
  const hooked = acquisitions.find(
    (acquisition) =>
      acquisition.demand === history.unloadHook.demand &&
      acquisition.ordinal === history.unloadHook.ordinal &&
      !acquisition.released,
  )
  if (history.unloadHook.kind !== `none` && hookEnabled(`unload`) && hooked)
    illegal(`unload`)

  function runStep(step: ReentryStep): void {
    const index = step.demand
    switch (step.kind) {
      case `request`:
        if (active[index]) throw new Illegal()
        request(index)
        return
      case `release`:
        if (!active[index]) throw new Illegal()
        release(index)
        return
      case `truncate`:
        truncate()
        return
      case `write`:
        if (rows.get(index) === step.value) throw new Illegal()
        context = `top-write`
        writeRow(index, step.value)
        context = `other`
        return
      case `delete`: {
        if (!rows.has(index)) throw new Illegal()
        const next = new Map(rows)
        next.delete(index)
        applyTransaction(next)
        return
      }
      case `settle`: {
        const held = acquisitions
          .filter((acquisition) => acquisition.status === `pending`)
          .sort(byLoadLabel)
        if (held.length === 0) throw new Illegal()
        settle(held[step.pick % held.length]!, step.outcome)
        return
      }
    }
  }

  // Legalization restores the model state after a dropped step.
  function cloneState() {
    return {
      rows: new Map(rows),
      active: [...active],
      callerAborted: [...callerAborted],
      acquisitions: acquisitions.map((acquisition) => ({ ...acquisition })),
      ordinals: [...ordinals],
      status,
      lastError,
      attemptFailure,
      replacementPending,
      generation,
      truncates,
      loadDepth,
      truncatesInLoad,
      startingReplay,
      trackers: trackers.map((tracker) => ({ ...tracker })),
      attemptFailures,
      replacementJudged,
      fired: { ...fired },
      disabled: new Set(disabled),
    }
  }
  function restoreState(saved: ReturnType<typeof cloneState>): void {
    rows.clear()
    for (const [index, current] of saved.rows) rows.set(index, current)
    active.splice(0, 2, ...saved.active)
    callerAborted.splice(0, 2, ...saved.callerAborted)
    acquisitions.splice(0, acquisitions.length, ...saved.acquisitions)
    ordinals.splice(0, 2, ...saved.ordinals)
    status = saved.status
    lastError = saved.lastError
    attemptFailure = saved.attemptFailure
    attemptFailures = saved.attemptFailures
    replacementJudged = saved.replacementJudged
    replacementPending = saved.replacementPending
    generation = saved.generation
    truncates = saved.truncates
    loadDepth = saved.loadDepth
    truncatesInLoad = saved.truncatesInLoad
    startingReplay = saved.startingReplay
    trackers.splice(0, trackers.length, ...saved.trackers)
    Object.assign(fired, saved.fired)
    disabled.clear()
    for (const hook of saved.disabled) disabled.add(hook)
    context = `other`
  }

  return {
    expected: {
      steps,
      // Every established lease is released exactly once by the end.
      leases: [...acquisitions].sort(byLoadLabel).map((acquisition) => ({
        load: loadLabel(acquisition.demand, acquisition.ordinal),
        truncatesBefore: acquisition.truncatesBefore,
        unloads: 1,
      })),
    },
    dropped,
    disabled,
    choicePoints,
  }
}

// Every order choice that the history reaches, depth first.
function eachChoice(
  history: ReentryHistory,
  legalize: boolean,
  visit: (simulation: Simulation) => void,
  prefix: ReadonlyArray<number> = [],
): void {
  const simulation = simulate(history, legalize, prefix)
  visit(simulation)
  for (let point = prefix.length; point < simulation.choicePoints; point++)
    eachChoice(history, legalize, visit, [
      ...prefix,
      ...Array.from({ length: point - prefix.length }, () => 0),
      1,
    ])
}

/**
 * Drop illegal steps and disable illegal hooks. A dropped step can make a
 * later hook legal or illegal, so legalization repeats until it is stable.
 */
export function resolveReentryHistory(history: ReentryHistory): ReentryHistory {
  let plan = history
  for (;;) {
    // A step or hook is legal only when it is legal under every free order.
    let dropped = new Set<number>()
    const disabled = new Set<`subscriber` | `unload` | `ready`>()
    eachChoice(plan, true, (simulation) => {
      if (dropped.size === 0) dropped = simulation.dropped
      for (const hook of simulation.disabled) disabled.add(hook)
    })
    if (dropped.size === 0 && disabled.size === 0) return plan
    plan = {
      ...plan,
      steps: plan.steps.filter((_, index) => !dropped.has(index)),
      subscriberHook: disabled.has(`subscriber`)
        ? { ...plan.subscriberHook, kind: `none` }
        : plan.subscriberHook,
      unloadHook: disabled.has(`unload`)
        ? { ...plan.unloadHook, kind: `none` }
        : plan.unloadHook,
      readyHook: disabled.has(`ready`)
        ? { ...plan.readyHook, kind: `none` }
        : plan.readyHook,
    }
  }
}

/** The allowed set: one expectation for each free replay order. */
export function reentryModel(
  plan: ReentryHistory,
): ReadonlyArray<ReentryExpected> {
  const allowed: Array<ReentryExpected> = []
  eachChoice(plan, false, ({ expected }) => allowed.push(expected))
  return allowed
}

// --- The production driver -------------------------------------------------

export const reentryStates = {
  settledInsideReplacement: `an obsolete acquisition settles inside its replacement acquisition`,
  subscriberTruncateInLoad: `the subscriber starts a truncate from a replay acquisition's write`,
  subscriberTruncateAtWrite: `the subscriber starts a truncate from a source write during replay`,
  loadTruncate: `a replay acquisition starts a newer truncate before it returns`,
  ordinaryLoadTruncate: `an ordinary acquisition starts a newer truncate before it returns`,
  callerAbortInLoad: `the caller aborts its request during the ordinary acquisition's own call`,
  callerAbortedHeld: `the acquisition whose caller aborted it during its own call is still held at a checkpoint`,
  ordinaryTruncateAfterFailedReplay: `an ordinary acquisition truncates before it returns after a replay acquisition failed`,
  ordinaryTruncateOverHeldReplay: `an ordinary acquisition truncates before it returns while a replay acquisition is held`,
  abortedOrdinaryHeldAfterReplacement: `the truncate replacement settles while the ordinary acquisition it aborted is still held`,
  supersededWithPeer: `a replay superseded at one demand's acquisition still has a peer demand to replay`,
  subscriberThrow: `the subscriber throws at a source commit during replay`,
  releaseAfterFailedPeer: `a demand whose replay failed is released after its peer replay succeeded`,
  acquireInUnload: `a demand is acquired while a truncate unloads a replaced lease`,
  reacquireAfterRelease: `the final demand is reacquired after its release during replay`,
  reacquireInReady: `the final demand is reacquired from the ready event of its release`,
  reacquireInUnload: `the final demand is reacquired from the unload of its held replay lease`,
  unloadDeleteDuringReplay: `a released lease's unload deletes a source row while a peer replay is held`,
  unloadDeleteOutsideReplay: `a released lease's unload deletes a source row outside replay`,
} as const

type DriverAcquisition = {
  demand: DemandIndex
  ordinal: number
  // Started by a request rather than by a truncate replay.
  ordinary: boolean
  // A truncate that this acquisition's own call started aborted it.
  abortedInOwnCall: boolean
  // Its caller aborted the request signal during its own call.
  callerAborted: boolean
  // That truncate's pending replacement.
  replacement?: Promise<void>
  options: LoadSubsetOptions
  deferred: ReturnType<typeof createDeferred<void>> | undefined
  error: Error
  settled: boolean
  returned: boolean
  truncatesBefore: number
  unloads: number
  outcome?: `resolve` | `reject`
}

export async function runReentryHistory(
  plan: ReentryHistory,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  let sync!: Parameters<SyncConfig<ReplayRow>[`sync`]>[0]
  const acquisitions: Array<DriverAcquisition> = []
  const ordinals = [0, 0]
  const wheres = reentryDemandIds.map((id) =>
    id === `two` && plan.overlap
      ? new Func(`in`, [new PropRef([`id`]), new Value([`one`, `two`])])
      : new Func(`eq`, [new PropRef([`id`]), new Value(id)]),
  )
  const listenerFailure = new Error(`replay subscriber failed`)
  const fired = { subscriber: false, unload: false, ready: false }
  const reached = new Set<string>()
  const reach = (state: string) => {
    if (reached.has(state)) return
    reached.add(state)
    observe(`reach`, state)
  }
  let loadDepth = 0
  // The demands that the driver's own requests and releases keep active.
  const activeDemands = new Set<DemandIndex>()
  // A replay starts its acquisitions after the call that applied its
  // truncate returns, so every `loadSubset` call inside a request is the
  // request's ordinary acquisition.
  let requesting = 0
  // Each request carries its caller's own abort signal.
  const callers: Array<AbortController | undefined> = [undefined, undefined]
  const requestDemand = (index: DemandIndex) => {
    activeDemands.add(index)
    requesting++
    const caller = new AbortController()
    callers[index] = caller
    try {
      subscription.requestSnapshot({
        where: wheres[index],
        optimizedOnly: false,
        signal: caller.signal,
      })
    } finally {
      requesting--
    }
  }
  let truncates = 0
  let currentStep: ReentryStep | undefined
  const errorLabel = (error: unknown): string => {
    if (error === listenerFailure) return listenerFailureLabel
    const owner = acquisitions.find((candidate) => candidate.error === error)
    if (owner) return loadLabel(owner.demand, owner.ordinal)
    return `other: ${error instanceof Error ? error.message : String(error)}`
  }
  const truncate = () => {
    truncates++
    sync.begin()
    sync.truncate()
    sync.commit()
  }
  const writeRow = (index: DemandIndex, written: number) => {
    const id = reentryDemandIds[index]
    sync.begin()
    sync.write({
      type: collection.has(id) ? `update` : `insert`,
      value: { id, value: written },
    })
    sync.commit()
  }
  const settle = (
    acquisition: DriverAcquisition,
    settledAs: `resolve` | `reject`,
  ) => {
    settlements.push({
      load: loadLabel(acquisition.demand, acquisition.ordinal),
      aborted: acquisition.options.signal?.aborted === true,
    })
    acquisition.settled = true
    acquisition.outcome = settledAs
    if (settledAs === `resolve`) acquisition.deferred!.resolve()
    else acquisition.deferred!.reject(acquisition.error)
  }

  const collection = createCollection<ReplayRow>({
    id: `subscription-replay-reentry`,
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    sync: {
      sync: (operations) => {
        sync = operations
        operations.markReady()
        return {
          loadSubset: (options) => {
            const index = wheres.findIndex((where) => where === options.where)
            if (index < 0) throw new Error(`Subset request lost its demand`)
            const demandIndex = index as DemandIndex
            const ordinal = ordinals[demandIndex]!++
            const load = reentryLoadFor(plan, demandIndex, ordinal)
            const acquisition: DriverAcquisition = {
              demand: demandIndex,
              ordinal,
              ordinary: requesting > 0,
              abortedInOwnCall: false,
              callerAborted: false,
              options,
              deferred:
                load.result === `pending` ? createDeferred() : undefined,
              error: new Error(
                `replay load ${loadLabel(demandIndex, ordinal)}`,
              ),
              settled: load.result !== `pending`,
              returned: false,
              truncatesBefore: truncates,
              unloads: 0,
            }
            acquisitions.push(acquisition)
            loadDepth++
            try {
              if (load.write !== null) writeRow(demandIndex, load.write)
              if (load.hook === `truncate`) {
                const failedReplay = acquisitions.some(
                  (candidate) =>
                    !candidate.ordinary &&
                    candidate.error === subscription.lastError,
                )
                const heldReplay = acquisitions.some(
                  (candidate) => !candidate.ordinary && !candidate.settled,
                )
                truncate()
                acquisition.abortedInOwnCall = options.signal?.aborted === true
                acquisition.replacement =
                  subscription.pendingTruncateReplacement
                if (acquisition.abortedInOwnCall && acquisition.ordinary) {
                  reach(reentryStates.ordinaryLoadTruncate)
                  if (failedReplay)
                    reach(reentryStates.ordinaryTruncateAfterFailedReplay)
                  if (heldReplay)
                    reach(reentryStates.ordinaryTruncateOverHeldReplay)
                } else if (acquisition.abortedInOwnCall) {
                  reach(reentryStates.loadTruncate)
                  if (activeDemands.size === 2)
                    reach(reentryStates.supersededWithPeer)
                }
              } else if (load.hook === `abort`) {
                callers[demandIndex]!.abort()
                acquisition.callerAborted = true
                if (acquisition.ordinary && options.signal?.aborted)
                  reach(reentryStates.callerAbortInLoad)
              } else if (load.hook === `settle-older`) {
                const older = acquisitions.find(
                  (candidate) =>
                    candidate.demand === demandIndex &&
                    candidate.returned &&
                    !candidate.settled,
                )
                if (older) {
                  if (older.options.signal?.aborted)
                    reach(reentryStates.settledInsideReplacement)
                  settle(older, load.hookOutcome)
                }
              }
            } finally {
              loadDepth--
              acquisition.returned = true
            }
            if (load.result === `throw`) throw acquisition.error
            return load.result === `sync` ? true : acquisition.deferred!.promise
          },
          unloadSubset: (options) => {
            const acquisition = acquisitions.find(
              (candidate) => candidate.options === options,
            )
            if (!acquisition) throw new Error(`Unload of an unknown lease`)
            acquisition.unloads++
            const hook = plan.unloadHook
            if (
              hook.kind === `delete` &&
              !fired.unload &&
              hook.demand === acquisition.demand &&
              hook.ordinal === acquisition.ordinal
            ) {
              fired.unload = true
              const id = reentryDemandIds[hook.target]
              if (currentStep?.kind === `release`)
                reach(
                  subscription.status === `loadingSubset`
                    ? reentryStates.unloadDeleteDuringReplay
                    : reentryStates.unloadDeleteOutsideReplay,
                )
              // The fake source deletes the row only while it holds it.
              if (collection.has(id)) {
                sync.begin()
                sync.write({ type: `delete`, key: id })
                sync.commit()
              }
            }
            if (
              hook.kind === `request` &&
              !fired.unload &&
              hook.demand === acquisition.demand &&
              hook.ordinal === acquisition.ordinal
            ) {
              fired.unload = true
              if (
                currentStep?.kind === `truncate` &&
                hook.target !== hook.demand
              )
                reach(reentryStates.acquireInUnload)
              if (
                currentStep?.kind === `release` &&
                hook.target === hook.demand
              )
                reach(reentryStates.reacquireInUnload)
              requestDemand(hook.target)
            }
          },
        }
      },
    },
  })

  const visible = new Map<string | number, ReplayRow>()
  let batches: Array<Array<ReplayChange>> = []
  let statusChanges: Array<string> = []
  let errors: Array<string> = []
  let settlements: Array<{ load: string; aborted: boolean }> = []
  const subscription: CollectionSubscription = collection.subscribeChanges(
    (changes) => {
      const batch = recordPublishedChanges(visible, changes)
      if (batch.length > 0) batches.push(sortedChanges(batch))
      const hook = plan.subscriberHook
      if (hook.kind === `none` || fired.subscriber) return
      const id = reentryDemandIds[hook.demand]
      if (
        !batch.some(
          (change) =>
            change.type !== `delete` &&
            change.key === id &&
            change.value.value === hook.value,
        )
      )
        return
      fired.subscriber = true
      if (hook.kind === `throw`) {
        if (subscription.status === `loadingSubset`)
          reach(reentryStates.subscriberThrow)
        throw listenerFailure
      }
      if (loadDepth > 0 && truncates > 0)
        reach(reentryStates.subscriberTruncateInLoad)
      if (loadDepth === 0 && subscription.status === `loadingSubset`)
        reach(reentryStates.subscriberTruncateAtWrite)
      truncate()
    },
  )
  subscription.on(`status:change`, ({ status }) => {
    statusChanges.push(status)
  })
  subscription.on(`status:ready`, () => {
    const hook = plan.readyHook
    if (hook.kind === `none` || fired.ready) return
    fired.ready = true
    if (currentStep?.kind === `release` && currentStep.demand === hook.demand)
      reach(reentryStates.reacquireInReady)
    requestDemand(hook.demand)
  })
  subscription.on(`loadSubset:error`, ({ error }) => {
    errors.push(errorLabel(error))
  })

  type Tracker = { promise: Promise<void>; state: string }
  const trackers: Array<Tracker> = []
  const track = () => {
    const promise = subscription.pendingTruncateReplacement
    if (!promise || trackers.some((tracker) => tracker.promise === promise))
      return
    const tracker: Tracker = { promise, state: `pending` }
    trackers.push(tracker)
    promise.then(
      () => {
        tracker.state = `fulfilled`
      },
      (error: unknown) => {
        tracker.state = `rejected:${errorLabel(error)}`
      },
    )
  }
  const sortedVisible = () =>
    [...visible.values()].sort((left, right) => left.id.localeCompare(right.id))
  const releasedDuringReplay = new Set<DemandIndex>()

  try {
    for (const [stepIndex, step] of plan.steps.entries()) {
      currentStep = step
      batches = []
      statusChanges = []
      errors = []
      settlements = []
      let thrown: string | null = null
      const loadingBefore = subscription.status === `loadingSubset`
      try {
        switch (step.kind) {
          case `request`:
            if (releasedDuringReplay.has(step.demand))
              reach(reentryStates.reacquireAfterRelease)
            requestDemand(step.demand)
            break
          case `release`: {
            const own = acquisitions.filter(
              (candidate) => candidate.demand === step.demand,
            )
            const peer = acquisitions.filter(
              (candidate) => candidate.demand !== step.demand,
            )
            if (
              own.at(-1)?.outcome === `reject` &&
              peer.at(-1)?.outcome === `resolve` &&
              truncates > 0
            )
              reach(reentryStates.releaseAfterFailedPeer)
            activeDemands.delete(step.demand)
            subscription.releaseSnapshot(wheres[step.demand]!)
            if (loadingBefore) releasedDuringReplay.add(step.demand)
            break
          }
          case `truncate`:
            truncate()
            break
          case `write`:
            writeRow(step.demand, step.value)
            break
          case `delete`:
            sync.begin()
            sync.write({ type: `delete`, key: reentryDemandIds[step.demand] })
            sync.commit()
            break
          case `settle`: {
            const held = acquisitions
              .filter((candidate) => !candidate.settled)
              .sort(byLoadLabel)
            settle(held[step.pick % held.length]!, step.outcome)
            break
          }
        }
      } catch (error) {
        thrown = errorLabel(error)
      }
      await flushPromises()
      track()
      if (
        acquisitions.some(
          ({ ordinary, abortedInOwnCall, settled, replacement }) =>
            ordinary &&
            abortedInOwnCall &&
            !settled &&
            trackers.some(
              (tracker) =>
                tracker.promise === replacement && tracker.state !== `pending`,
            ),
        )
      )
        reach(reentryStates.abortedOrdinaryHeldAfterReplacement)
      if (acquisitions.some((each) => each.callerAborted && !each.settled))
        reach(reentryStates.callerAbortedHeld)
      const lastError = subscription.lastError
      observe(`step ${stepIndex}: ${step.kind}`, {
        rows: sortedVisible(),
        source: collection.toArray
          .map(({ id, value: current }) => ({ id, value: current }))
          .sort((left, right) => left.id.localeCompare(right.id)),
        status: subscription.status,
        statusChanges,
        batches,
        errors,
        lastError: lastError === undefined ? null : errorLabel(lastError),
        thrown,
        settlements,
        replacements: trackers.map((tracker) => tracker.state),
        loads: [...ordinals],
      } satisfies ReentryCheckpoint)
    }
    currentStep = undefined
    subscription.unsubscribe()
    for (const acquisition of acquisitions)
      if (!acquisition.settled) acquisition.deferred?.resolve()
    await flushPromises()
    observe(
      `leases`,
      [...acquisitions].sort(byLoadLabel).map((acquisition) => ({
        load: loadLabel(acquisition.demand, acquisition.ordinal),
        truncatesBefore: acquisition.truncatesBefore,
        unloads: acquisition.unloads,
      })),
    )
  } finally {
    for (const acquisition of acquisitions)
      if (!acquisition.settled) acquisition.deferred?.resolve()
    await flushPromises()
    subscription.unsubscribe()
    await collection.cleanup()
  }
}

// --- The check -------------------------------------------------------------

export function checkReentry(
  law: string,
  observations: ReadonlyArray<Observation>,
  allowed: ReadonlyArray<ReentryExpected>,
): Verdict {
  // Accept the trace when it refines any allowed replay order; otherwise
  // report its difference from the first order.
  const verdicts = allowed.map((expected) =>
    checkOneOrder(law, observations, expected),
  )
  return verdicts.find((verdict) => verdict.kind === `pass`) ?? verdicts[0]!
}

function checkOneOrder(
  law: string,
  observations: ReadonlyArray<Observation>,
  expected: ReentryExpected,
): Verdict {
  const stepObservations = observations.filter(({ checkpoint }) =>
    checkpoint.startsWith(`step `),
  )
  const lengthMismatch = differs(
    `step checkpoints`,
    law,
    stepObservations.length,
    expected.steps.length,
  )
  if (lengthMismatch) return lengthMismatch
  for (const [index, observation] of stepObservations.entries()) {
    const owed = expected.steps[index]!
    const actual = observation.value as ReentryCheckpoint
    // A replacement settlement that the contract leaves open is not judged.
    const replacements = owed.replacements.map((state, tracker) =>
      state === `open` ? actual.replacements[tracker] : state,
    )
    const verdict = differs(observation.checkpoint, law, actual, {
      ...owed,
      replacements,
    })
    if (verdict) return verdict
  }
  const leases = observations.find(({ checkpoint }) => checkpoint === `leases`)
  return differs(`leases`, law, leases?.value, expected.leases) ?? pass
}
