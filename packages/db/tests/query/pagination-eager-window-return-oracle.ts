/**
 * An initialized eager window move returns literal true when it starts no
 * subset loading. Its rows and getWindow() already describe the completed
 * window at that direct return, before any Promise reactions run. This
 * companion extends the primary pagination owner's full-sort/slice judgment.
 *
 * ```ts
 * live.utils.setWindow({ offset: 1, limit: 2 }) // → true and the completed window, when no new core snapshot or context deferral is needed
 * live.utils.getWindow() // → the completed offset and limit
 * ```
 *
 * Awaiting every result can erase a needless Promise or wait forever for an
 * operation that repeatedly defers itself. The production driver records the
 * direct result, rows and settled bounds first. It observes any returned
 * Promise's rejection and starts real live-query Collection cleanup on the
 * same stack. Cleanup start ends the sync run; its Promise settles later.
 *
 * For every valid move over this initialized, fully loaded eager source,
 * outside publication, transaction and other window work, which starts no
 * core snapshot request, the public return is true and the completed window
 * equals independent full recomputation. Eager mode bypasses the adapter's
 * loadSubset callback; it does not bypass core ordered snapshot requests.
 * Authority: LiveQueryCollectionUtils.setWindow's public return JSDoc and
 * ARCHITECTURE.md, Atomic window publication. The architecture's separate
 * synchronous initial-load cut does not authorize this judgment.
 *
 * The model reads authored finite numeric rows and normalized window options.
 * Generated histories vary both directions, configured indexed/scan sources,
 * empty sources, ties, zero capacity, equal/changed bounds and partial options.
 * Actual startup, initial rows, context, pending loading and public snapshot
 * entries establish the narrow premise; the direct result never determines
 * eligibility or reach. Covering-prefix constructions move inside established
 * local rows. A separate receiver keeps every legal loading history and waits
 * for its complete window under the primary owner's existing window law.
 * A native true completes at the saved direct snapshot even if core requested
 * data; only a native Promise supplies a later completion cut. An adapter's
 * literal result is separate from the public setWindow result.
 *
 * This projection has one eager source, ordinary data accessors and bounded
 * nonnegative integer windows. Existing loading, replay, transaction and
 * publication histories retain their asynchronous alternatives. It establishes
 * no provider, framework, elapsed-time, index-selection or general work law.
 */
import { isDeepStrictEqual } from 'node:util'
import { fc } from '@fast-check/vitest'
import { createCollection } from '../../src/collection/index.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { createLiveQueryCollection } from '../../src/query/live-query-collection.js'
import { getActivePublicationContext } from '../../src/scheduler.js'
import {
  createTransaction,
  getActiveTransaction,
} from '../../src/transactions.js'
import { oracleProperty } from '../oracle-config.js'
import { recordEagerWindowSnapshots } from './pagination-eager-window-recorder.js'
import { referenceWindowRows } from './pagination-model-oracle.js'
import type { Observation, Verdict } from '../oracle-config.js'
import type { CoreSnapshotTrace } from './pagination-eager-window-recorder.js'
import type { PageRow } from './pagination-support.js'

export type EagerWindowReturnHistory = {
  ranks: Array<number>
  firstId: number
  idStep: number
  direction: `asc` | `desc`
  indexed: boolean
  initialOffset: number
  initialLimit: number
  offset: number
  limit: number
  options: `both` | `offset` | `limit` | `empty`
}
type Window = { offset: number; limit: number }
type Snapshot = { rows: Array<PageRow>; window: Window | undefined }
type ReturnKind = `true` | `promise` | `other` | `throw`
type Settlement =
  | { kind: `literal` }
  | { kind: `fulfilled` }
  | { kind: `rejected`; error: unknown }
type ReadyFact = Snapshot & {
  sourceRows: Array<PageRow>
  sourceStatus: string
  liveStatus: string
  startupCalls: number
  sourceApplied: boolean
  subsetCalls: number
  indexCount: number
  sourcePreloaded: boolean
  livePreloaded: boolean
  isLoadingSubset: boolean
  core: CoreSnapshotTrace
}
type CallFact = Snapshot & {
  returned: ReturnKind
  publication: boolean
  transaction: boolean
  subsetCalls: number
  sourceDependents: number
  isLoadingSubset: boolean
  loadingTransitions: Array<boolean>
  core: ReadyFact[`core`]
}
type SettledFact = Snapshot & {
  outcome: Settlement | undefined
  isLoadingSubset: boolean
  core: ReadyFact[`core`]
}

// Primitive record leaves let the framework take constructed histories back.
// Bounds include empty input, ties, zero windows, and offsets beyond the source.
export const eagerWindowReturnArbitrary = fc.record({
  ranks: fc.array(fc.integer({ min: -5, max: 5 }), { maxLength: 8 }),
  firstId: fc.integer({ min: 1, max: 1000 }),
  idStep: fc.integer({ min: 1, max: 4 }),
  direction: fc.constantFrom(`asc` as const, `desc` as const),
  indexed: fc.boolean(),
  initialOffset: fc.integer({ min: 0, max: 6 }),
  initialLimit: fc.integer({ min: 0, max: 4 }),
  offset: fc.integer({ min: 0, max: 6 }),
  limit: fc.integer({ min: 0, max: 4 }),
  options: fc.constantFrom(
    `both` as const,
    `offset` as const,
    `limit` as const,
    `empty` as const,
  ),
})

export function eagerWindowReturnPlan(h: EagerWindowReturnHistory) {
  const rows = h.ranks.map((rank, i) =>
    Object.freeze({ id: h.firstId + i * h.idStep, rank }),
  )
  const initial = { offset: h.initialOffset, limit: h.initialLimit }
  const options = {
    ...(h.options === `both` || h.options === `offset`
      ? { offset: h.offset }
      : {}),
    ...(h.options === `both` || h.options === `limit`
      ? { limit: h.limit }
      : {}),
  }
  // Omitted bounds inherit settled options because no preceding move is active.
  return {
    rows,
    initial,
    options,
    requested: {
      offset: options.offset ?? initial.offset,
      limit: options.limit ?? initial.limit,
    },
  }
}

// The primary pagination reference independently sorts authored rows and slices
// the requested window. No production order/loader state supplies its answer.
export function eagerWindowReturnModel(h: EagerWindowReturnHistory) {
  const p = eagerWindowReturnPlan(h)
  return {
    initial: {
      rows: referenceWindowRows(p.rows, h.direction, p.initial),
      window: p.initial,
    },
    completed: {
      rows: referenceWindowRows(p.rows, h.direction, p.requested),
      window: p.requested,
    },
  }
}

const premiseState = `initialized eager window with no pending work, new core snapshot or context deferral`
const routeState = (
  h: Pick<EagerWindowReturnHistory, `direction` | `indexed`>,
) =>
  `${h.direction} eager window with ${h.indexed ? `installed indexes` : `no indexes`}`
const sameState = `same eager window requested`
const changedState = `changed eager window requested`
const zeroState = `zero-capacity eager window requested`
const optionState = (options: EagerWindowReturnHistory[`options`]) =>
  `${options} window options applied`

export function eagerWindowReturnStates(h: EagerWindowReturnHistory) {
  const p = eagerWindowReturnPlan(h)
  return [
    premiseState,
    routeState(h),
    isDeepStrictEqual(p.initial, p.requested) ? sameState : changedState,
    ...(p.requested.limit === 0 ? [zeroState] : []),
    optionState(h.options),
    ...(p.rows.length === 0 ? [`empty eager source without new work`] : []),
    ...(p.rows.length === 1 ? [`singleton eager source without new work`] : []),
  ]
}

// Test-only apparatus knobs. The registered production drivers use neither.
// The transaction control creates a real core-owned deferred move; it never
// substitutes an unrelated pending Promise. Source cleanup faults are genuine
// adapter cleanup failures after live-query teardown has released the source.
export type EagerWindowReturnControls = {
  transaction?: boolean
  sourceCleanupError?: Error
}
let sequence = 0
export async function driveEagerWindowReturn(
  h: EagerWindowReturnHistory,
  observe: (checkpoint: string, value: unknown) => void,
  controls: EagerWindowReturnControls = {},
): Promise<void> {
  await driveEagerWindow(h, observe, `direct`, controls)
}

// This thin receiving driver uses the same authored rows, exact partial call
// and full-sort model as the primary ordered-window judgment. Native true is
// checked at direct completion; a native Promise finishes before cleanup.
// Loading cases receive no unconditional literal-true demand.
export async function driveEagerWindowSettlement(
  h: EagerWindowReturnHistory,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  await driveEagerWindow(h, observe, `settled`)
}

async function driveEagerWindow(
  h: EagerWindowReturnHistory,
  observe: (checkpoint: string, value: unknown) => void,
  schedule: `direct` | `settled`,
  controls: EagerWindowReturnControls = {},
): Promise<void> {
  const recorder = recordEagerWindowSnapshots()
  try {
    await driveRecordedEagerWindow(h, observe, schedule, controls, recorder)
  } finally {
    recorder.restore()
  }
}

async function driveRecordedEagerWindow(
  h: EagerWindowReturnHistory,
  observe: (checkpoint: string, value: unknown) => void,
  schedule: `direct` | `settled`,
  controls: EagerWindowReturnControls,
  recorder: ReturnType<typeof recordEagerWindowSnapshots>,
): Promise<void> {
  const p = eagerWindowReturnPlan(h)
  let startupCalls = 0
  let subsetCalls = 0
  let sourceCleanupCalls = 0
  let sourceApplied = false
  let applied: true | Promise<void> = true
  const source = createCollection<PageRow, number>({
    id: `eager-window-return-${sequence++}`,
    getKey: (row) => row.id,
    syncMode: `eager`,
    autoIndex: `off`,
    sync: {
      sync: (operations) => {
        startupCalls++
        operations.begin()
        for (const row of p.rows)
          operations.write({ type: `insert`, value: { ...row } })
        const receipt = operations.commit()
        if (receipt === true) sourceApplied = true
        else
          applied = receipt.then(() => {
            sourceApplied = true
          })
        operations.markReady()
        return {
          loadSubset: () => {
            subsetCalls++
            return true
          },
          cleanup: () => {
            sourceCleanupCalls++
            if (controls.sourceCleanupError) throw controls.sourceCleanupError
          },
        }
      },
    },
  })
  if (h.indexed) {
    source.createIndex((row) => row.rank, { indexType: BTreeIndex })
    source.createIndex((row) => row.id, { indexType: BTreeIndex })
  }
  const live = createLiveQueryCollection((query) =>
    query
      .from({ row: source })
      .orderBy(({ row }) => row.rank, h.direction)
      .orderBy(({ row }) => row.id, `asc`)
      .offset(p.initial.offset)
      .limit(p.initial.limit)
      .select(({ row }) => ({ id: row.id, rank: row.rank })),
  )
  const loadingTransitions: Array<boolean> = []
  const stopLoadingObservation = live.on(`loadingSubset:change`, (event) =>
    loadingTransitions.push(event.isLoadingSubset),
  )
  const snapshot = (): Snapshot => ({
    rows: [...live.values()].map(({ id, rank }) => ({ id, rank })),
    window: live.utils.getWindow(),
  })
  let ready: ReadyFact | undefined
  let call: CallFact | undefined
  let settled: SettledFact | undefined
  let operation: Promise<Settlement> | undefined
  let liveCleanup: Promise<void> | undefined
  const failures: Array<unknown> = []
  let sourcePreloaded = false
  let livePreloaded = false
  try {
    await source.preload()
    sourcePreloaded = true
    await applied
    await live.preload()
    livePreloaded = true
    ready = {
      ...snapshot(),
      sourceRows: [...source.values()].map(({ id, rank }) => ({ id, rank })),
      sourceStatus: source.status,
      liveStatus: live.status,
      startupCalls,
      sourceApplied,
      subsetCalls,
      indexCount: source.indexes.size,
      sourcePreloaded,
      livePreloaded,
      isLoadingSubset: live.isLoadingSubset,
      core: recorder.snapshot(),
    }
    observe(`eager ready window`, ready)

    const startCleanup = () => {
      recorder.setPhase(`cleanup`)
      liveCleanup = live.cleanup()
      void liveCleanup.catch(() => undefined)
      observe(`eager cleanup started`, {
        sourceDependents: source.subscribers.length,
      })
    }

    const invoke = () => {
      recorder.setPhase(`move`)
      const context = {
        publication: getActivePublicationContext() !== undefined,
        transaction: getActiveTransaction() !== undefined,
      }
      let returned: ReturnKind = `throw`
      try {
        const result = live.utils.setWindow(p.options)
        returned =
          result === true
            ? `true`
            : result instanceof Promise
              ? `promise`
              : `other`
        // Attach before cleanup can reject the real returned Promise. Both
        // callbacks return data, so observing rejection cannot leak another one.
        operation =
          result instanceof Promise
            ? result.then(
                (): Settlement => ({ kind: `fulfilled` }),
                (error: unknown): Settlement => ({ kind: `rejected`, error }),
              )
            : Promise.resolve<Settlement>({ kind: `literal` })
      } catch (error) {
        failures.push(error)
      }
      call = {
        ...snapshot(),
        returned,
        ...context,
        subsetCalls,
        sourceDependents: source.subscribers.length,
        isLoadingSubset: live.isLoadingSubset,
        loadingTransitions: [...loadingTransitions],
        core: recorder.snapshot(),
      }
      observe(`eager direct return`, call)
      // The direct schedule has no await, queued callback or timing helper
      // between setWindow, these public observations and cleanup start.
      if (schedule === `direct`) startCleanup()
    }
    if (controls.transaction) {
      const transaction = createTransaction({
        autoCommit: false,
        mutationFn: async () => {},
      })
      try {
        transaction.mutate(invoke)
      } finally {
        if (transaction.state === `pending`) transaction.rollback()
      }
    } else invoke()
    if (schedule === `settled`) {
      // Literal true is completion on this call stack, even when core entered
      // a snapshot. Only an actual native Promise supplies a later cut.
      const outcome: Settlement | undefined =
        call?.returned === `true`
          ? { kind: `literal` }
          : call?.returned === `promise` && operation
            ? await operation
            : undefined
      settled = {
        ...snapshot(),
        outcome,
        isLoadingSubset: live.isLoadingSubset,
        core: recorder.snapshot(),
      }
      observe(`eager settled window`, settled)
      if (outcome?.kind === `rejected`) failures.push(outcome.error)
      startCleanup()
    }
  } catch (error) {
    failures.push(error)
  }

  // Always join real cleanup and the observed operation. Cleanup errors remain
  // data and raw exceptions; they cannot prevent the saved return comparison.
  try {
    await (liveCleanup ?? live.cleanup())
  } catch (error) {
    failures.push(error)
  }
  if (operation) observe(`eager operation settled`, await operation)
  observe(`eager cleanup settled`, {
    liveStatus: live.status,
    sourceDependents: source.subscribers.length,
  })
  try {
    await source.cleanup()
  } catch (error) {
    failures.push(error)
  }
  observe(`eager source cleanup`, {
    sourceCleanupCalls,
    status: source.status,
  })
  stopLoadingObservation()

  // Eligibility and reach depend on what the fixture established, never on
  // whether production returned the answer this oracle requires.
  if (
    schedule === `direct` &&
    ready &&
    call &&
    eagerPremise(h, ready, call) &&
    noNewCoreSnapshot(call)
  )
    for (const state of eagerWindowReturnStates(h)) observe(`reach`, state)
  if (
    schedule === `settled` &&
    ready &&
    call &&
    settled?.outcome &&
    settled.outcome.kind !== `rejected` &&
    eagerPremise(h, ready, call)
  )
    for (const state of eagerWindowSettlementStates(h, call))
      observe(`reach`, state)
  observe(`eager receiver completed`, true)
  if (failures.length)
    throw new AggregateError(
      failures,
      `Eager window receiver or cleanup failed`,
      {
        cause: failures[0],
      },
    )
}

function eagerPremise(
  h: EagerWindowReturnHistory,
  ready: ReadyFact,
  call: CallFact,
) {
  const sourceRows = [...ready.sourceRows].sort(
    (left, right) => left.id - right.id,
  )
  return (
    ready.sourcePreloaded &&
    ready.livePreloaded &&
    !ready.isLoadingSubset &&
    ready.sourceApplied &&
    ready.sourceStatus === `ready` &&
    ready.liveStatus === `ready` &&
    ready.startupCalls === 1 &&
    ready.subsetCalls === 0 &&
    call.subsetCalls === 0 &&
    isDeepStrictEqual(sourceRows, eagerWindowReturnPlan(h).rows) &&
    (h.indexed ? ready.indexCount >= 2 : ready.indexCount === 0) &&
    !call.publication &&
    !call.transaction
  )
}

function moveCoreSnapshots(call: CallFact) {
  return call.core.entries.filter(({ phase }) => phase === `move`)
}

function noNewCoreSnapshot(call: CallFact): boolean {
  return moveCoreSnapshots(call).length === 0
}

function fact<T>(
  trace: ReadonlyArray<Observation>,
  checkpoint: string,
): T | undefined {
  return trace.find((observation) => observation.checkpoint === checkpoint)
    ?.value as T | undefined
}

export function checkEagerWindowReturn(
  h: EagerWindowReturnHistory,
  trace: ReadonlyArray<Observation>,
  expected = eagerWindowReturnModel(h),
): Verdict {
  const bad = (
    law: string,
    checkpoint: string,
    difference: string,
  ): Verdict => ({
    kind: `violation`,
    law,
    checkpoint,
    difference: `${difference}; receiver facts ${JSON.stringify({ ready, call })}`,
  })
  const ready = fact<ReadyFact>(trace, `eager ready window`)
  const call = fact<CallFact>(trace, `eager direct return`)
  const completed = fact<boolean>(trace, `eager receiver completed`)
  if (
    ready &&
    !isDeepStrictEqual(
      { rows: ready.rows, window: ready.window },
      expected.initial,
    )
  )
    return bad(
      `initial eager window`,
      `eager ready window`,
      `Initial rows or settled bounds differ from full recomputation`,
    )
  // A production throw keeps its runtime-failure identity. The framework will
  // rethrow the original driver error when this recorded prefix is accepted.
  if (call?.returned === `throw`) return { kind: `pass` }
  if (ready && call) {
    if (!eagerPremise(h, ready, call))
      return bad(
        `eager receiver premise`,
        `eager direct return`,
        `The receiver did not establish initialized eager operation without preceding loading or context deferral`,
      )
    if (noNewCoreSnapshot(call) && call.returned !== `true`)
      return bad(
        `eager window direct return`,
        `eager direct return`,
        `A no-subset eager move must return literal true; observed ${call.returned}`,
      )
    if (
      noNewCoreSnapshot(call) &&
      !isDeepStrictEqual(
        { rows: call.rows, window: call.window },
        expected.completed,
      )
    )
      return bad(
        `completed eager window`,
        `eager direct return`,
        `Direct-return rows or settled bounds differ from full recomputation`,
      )
  }
  if (!completed) return { kind: `pass` }
  for (const cut of [
    `eager ready window`,
    `eager direct return`,
    `eager cleanup started`,
    `eager operation settled`,
    `eager cleanup settled`,
    `eager source cleanup`,
  ])
    if (!trace.some(({ checkpoint }) => checkpoint === cut))
      return bad(
        `eager receiver observations`,
        cut,
        `A completed receiver omitted ${cut}`,
      )
  const entered = new Set(
    trace
      .filter(({ checkpoint }) => checkpoint === `reach`)
      .map(({ value }) => value),
  )
  const required =
    call && noNewCoreSnapshot(call) ? eagerWindowReturnStates(h) : []
  const missing = required.find((state) => !entered.has(state))
  return missing
    ? bad(
        `eager window receiving reach`,
        `eager receiver completed`,
        `Missing ${missing}`,
      )
    : { kind: `pass` }
}

const routes = ([`asc`, `desc`] as const).flatMap((direction) =>
  [false, true].map((indexed) => ({ direction, indexed })),
)
const forms = [`changed`, `same`, `zero`, `offset`, `limit`, `empty`] as const

// A changed nonempty interval and an earlier offset-only move both need at
// least two rows. The covering end stays within the existing bound of four.
// Empty/singleton sources retain separate same/zero constructions below and
// unrestricted loading histories in the settled-window receiving property.
function coveringRanks(base: EagerWindowReturnHistory): Array<number> {
  const ranks = [...base.ranks.slice(0, 4)]
  while (ranks.length < 2) ranks.push(((base.firstId + ranks.length) % 11) - 5)
  return ranks
}
const constructionBase: EagerWindowReturnHistory = {
  ranks: [],
  firstId: 1,
  idStep: 1,
  direction: `asc`,
  indexed: false,
  initialOffset: 0,
  initialLimit: 1,
  offset: 0,
  limit: 1,
  options: `both`,
}
const coveredConstructions = routes.flatMap((route) =>
  forms.map((form) => {
    const build = (
      base: EagerWindowReturnHistory,
    ): EagerWindowReturnHistory => {
      const ranks = coveringRanks(base)
      const count = ranks.length
      return {
        ...base,
        ...route,
        ranks,
        initialOffset: form === `offset` ? 1 : 0,
        initialLimit: form === `offset` ? count - 1 : count,
        offset: form === `changed` ? 1 : 0,
        limit:
          form === `zero`
            ? 0
            : form === `changed` || form === `limit`
              ? count - 1
              : count,
        options:
          form === `offset` || form === `limit` || form === `empty`
            ? form
            : `both`,
      }
    }
    const sample = build(constructionBase)
    return {
      name: `${routeState(route)}, ${form}`,
      enters: eagerWindowReturnStates(sample),
      build,
    }
  }),
)
export const eagerWindowReturnConstructions = [
  ...coveredConstructions,
  ...routes.flatMap((route) =>
    ([0, 1] as const).map((count) => {
      const build = (
        base: EagerWindowReturnHistory,
      ): EagerWindowReturnHistory => ({
        ...base,
        ...route,
        ranks: count === 0 ? [] : [base.ranks[0] ?? (base.firstId % 11) - 5],
        initialOffset: 0,
        initialLimit: count,
        offset: 0,
        limit: count,
        options: `both`,
      })
      return {
        name: `${routeState(route)}, ${count === 0 ? `empty` : `singleton`} source without new work`,
        enters: eagerWindowReturnStates(build(constructionBase)),
        build,
      }
    }),
  ),
]

const settledState = `eager window operation completed`
const coreRequestState = `eager move entered a core snapshot request`
const coreResultState = `eager move observed its core snapshot result`
const noCoreRequestState = `eager move completed without a new core snapshot`
function settlementStates(h: EagerWindowReturnHistory, coreWork: boolean) {
  return [
    settledState,
    routeState(h),
    optionState(h.options),
    coreWork ? coreRequestState : noCoreRequestState,
    ...(coreWork ? [coreResultState] : []),
    ...(h.ranks.length === 0 ? [`empty eager source moved`] : []),
    ...(h.ranks.length === 1 ? [`singleton eager source moved`] : []),
    ...(h.ranks.length > 0 && h.firstId !== 1
      ? [`nondefault eager source keys moved`]
      : []),
  ]
}
function eagerWindowSettlementStates(
  h: EagerWindowReturnHistory,
  call: CallFact,
) {
  const requests = moveCoreSnapshots(call)
  return settlementStates(h, requests.length > 0).filter(
    (state) =>
      state !== coreResultState ||
      call.core.results.some((result) =>
        requests.some((request) => request.sequence === result.entrySequence),
      ),
  )
}

// Keep loading alternatives in the primary owner's complete-window law. These
// builders retain empty/singleton sources, exact partial options and authored
// IDs; no translation to the older driver's ids 1..N erases those dimensions.
const loadingForms = [
  `empty opening`,
  `singleton opening`,
  `both`,
  `offset`,
  `limit`,
  `leading tie`,
] as const
export const eagerWindowSettlementConstructions = [
  ...eagerWindowReturnConstructions.map(({ name, build }) => ({
    name: `covered ${name}`,
    enters: settlementStates(build(constructionBase), false),
    build,
  })),
  ...([`asc`, `desc`] as const).flatMap((direction) =>
    loadingForms.map((form) => {
      const build = (
        base: EagerWindowReturnHistory,
      ): EagerWindowReturnHistory => {
        const start = (base.firstId % 8) - 5
        const ranks =
          form === `empty opening`
            ? []
            : form === `singleton opening`
              ? [base.ranks[0] ?? start]
              : form === `leading tie`
                ? direction === `asc`
                  ? [start, start, start + 1]
                  : [start + 1, start + 1, start]
                : coveringRanks(base).map((_rank, index) => start + index)
        return {
          ...base,
          ranks,
          direction,
          indexed: true,
          firstId: (base.firstId % 999) + 2,
          initialOffset: 0,
          initialLimit: form.endsWith(`opening`) ? 0 : 1,
          offset:
            form === `leading tie`
              ? 2
              : form === `both` || form === `offset`
                ? 1
                : 0,
          limit: form === `limit` ? 2 : 1,
          options: form === `offset` || form === `limit` ? form : `both`,
        }
      }
      return {
        name: `${direction} indexed loading ${form}`,
        enters: settlementStates(build(constructionBase), true),
        build,
      }
    }),
  ),
]

export function checkEagerWindowSettlement(
  h: EagerWindowReturnHistory,
  trace: ReadonlyArray<Observation>,
  expected = eagerWindowReturnModel(h),
): Verdict {
  const bad = (checkpoint: string, difference: string): Verdict => ({
    kind: `violation`,
    law: `eager complete window`,
    checkpoint,
    difference: `${difference}; receiver facts ${JSON.stringify({
      ready,
      call,
      settled: settled && {
        rows: settled.rows,
        window: settled.window,
        outcome: settled.outcome?.kind,
        isLoadingSubset: settled.isLoadingSubset,
        core: settled.core,
      },
    })}`,
  })
  const ready = fact<ReadyFact>(trace, `eager ready window`)
  const call = fact<CallFact>(trace, `eager direct return`)
  const settled = fact<SettledFact>(trace, `eager settled window`)
  const completed = fact<boolean>(trace, `eager receiver completed`)
  if (
    ready &&
    !isDeepStrictEqual(
      { rows: ready.rows, window: ready.window },
      expected.initial,
    )
  )
    return bad(
      `eager ready window`,
      `Initial rows or settled bounds differ from full recomputation`,
    )
  if (call?.returned === `throw`) return { kind: `pass` }
  if (ready && call && !eagerPremise(h, ready, call))
    return bad(
      `eager direct return`,
      `The receiver did not establish initialized eager operation without preceding work or context`,
    )
  if (
    call?.returned === `true` &&
    !isDeepStrictEqual(
      { rows: call.rows, window: call.window },
      expected.completed,
    )
  )
    return bad(
      `eager direct return`,
      `Literal true exposed rows or bounds before the complete window`,
    )
  if (settled) {
    if (!settled.outcome || settled.outcome.kind === `rejected`)
      return bad(
        `eager settled window`,
        `A legal eager window operation did not complete successfully`,
      )
    if (
      !isDeepStrictEqual(
        { rows: settled.rows, window: settled.window },
        expected.completed,
      )
    )
      return bad(
        `eager settled window`,
        `Settled rows or bounds differ from full recomputation`,
      )
  }
  if (!completed) return { kind: `pass` }
  if (!ready)
    return bad(
      `eager ready window`,
      `Completed receiving history omitted its initialized-source observation`,
    )
  if (!settled || !call)
    return bad(
      `eager settled window`,
      `Completed receiving history omitted its operation result`,
    )
  const entered = new Set(
    trace
      .filter(({ checkpoint }) => checkpoint === `reach`)
      .map(({ value }) => value),
  )
  const missing = eagerWindowSettlementStates(h, call).find(
    (state) => !entered.has(state),
  )
  return missing
    ? {
        kind: `violation`,
        law: `eager settled-window receiving reach`,
        checkpoint: `eager receiver completed`,
        difference: `Missing ${missing}`,
      }
    : { kind: `pass` }
}

export function registerEagerWindowReturnHistories(options: {
  owns: ReadonlyArray<string>
}): void {
  const calibrationHistory = eagerWindowReturnConstructions[0]!.name
  oracleProperty({
    id: `pagination.eager-window-direct-return`,
    law: {
      statement: `For every initialized fully loaded eager window with no preceding loading or context deferral, a move that starts no new core snapshot request returns literal true with rows and settled bounds equal to independent full recomputation at the direct return.`,
      authority: `LiveQueryCollectionUtils.setWindow return JSDoc in packages/db/src/query/live/collection-config-builder.ts; ARCHITECTURE.md, Atomic window publication.`,
      limits: `One eager core source; finite numeric rows and nonnegative integer bounds; configured installed-index/no-index routes. Public snapshot-entry absence and authored isolation establish the no-new-work premise; eager mode or zero adapter calls alone do not. Loading alternatives retain the complete-window receiving judgment. No replay/transaction/publication return guarantee, physical index-selection claim, provider or framework claim.`,
    },
    owns: options.owns,
    histories: {
      arbitrary: eagerWindowReturnArbitrary,
      runs: 100,
      fixedSeeds: [20261204],
      bases: 5,
      states: [
        ...new Set(
          eagerWindowReturnConstructions.flatMap(({ enters }) => enters),
        ),
      ],
      constructed: eagerWindowReturnConstructions,
    },
    model: eagerWindowReturnModel,
    driver: driveEagerWindowReturn,
    check: checkEagerWindowReturn,
    calibrations: [
      {
        name: `rejects a Promise substituted only in the saved direct result`,
        history: { constructed: calibrationHistory },
        law: `eager window direct return`,
        difference: `must return literal true; observed promise`,
        corrupt: (trace) =>
          trace.map((observation) =>
            observation.checkpoint === `eager direct return`
              ? {
                  ...observation,
                  value: {
                    ...(observation.value as CallFact),
                    returned: `promise`,
                  },
                }
              : observation,
          ),
      },
      {
        name: `preserves the saved return law through a real later cleanup fault`,
        history: { constructed: calibrationHistory },
        law: `eager window direct return`,
        difference: `must return literal true; observed promise`,
        driver: (h, observe) =>
          driveEagerWindowReturn(
            h,
            (checkpoint, value) =>
              observe(
                checkpoint,
                checkpoint === `eager direct return`
                  ? { ...(value as CallFact), returned: `promise` }
                  : value,
              ),
            {
              sourceCleanupError: new Error(
                `eager return calibration cleanup fault`,
              ),
            },
          ),
      },
      ...eagerWindowReturnConstructions.flatMap(({ name, enters }) =>
        enters.map((state) => ({
          name: `${name}: rejects omitted ${state}`,
          history: { constructed: name },
          law: `eager window receiving reach`,
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.filter(
              ({ checkpoint, value }) =>
                checkpoint !== `reach` || value !== state,
            ),
        })),
      ),
    ],
  })

  // Same complete-window law and referenceWindowRows as pagination.ordered-window;
  // this receiver preserves the authored IDs, empty source and partial options
  // that its older PaginationScenario grammar cannot represent directly.
  const receivingCalibration = `asc indexed loading empty opening`
  oracleProperty({
    id: `pagination.eager-window-settlement`,
    law: {
      statement: `For every legal initialized eager window move, successful operation completion exposes the requested effective window and rows equal to independent full recomputation.`,
      authority: `query/live/ARCHITECTURE.md: Atomic window publication; the existing pagination.ordered-window law and referenceWindowRows judgment.`,
      limits: `Thin core receiving driver for one eager numeric source and one move, including exact partial options, varied keys, zero/singleton sources, and indexed local loading. The driver permits both native return alternatives and waits before cleanup. No provider, framework, replay or transaction claim.`,
    },
    owns: options.owns,
    histories: {
      arbitrary: eagerWindowReturnArbitrary,
      runs: 100,
      fixedSeeds: [20261204],
      bases: 5,
      fixed: [
        {
          name: `empty indexed window opens with local core work`,
          history: { ...constructionBase, indexed: true, initialLimit: 0 },
        },
      ],
      states: [
        ...new Set(
          eagerWindowSettlementConstructions.flatMap(({ enters }) => enters),
        ),
      ],
      constructed: eagerWindowSettlementConstructions,
    },
    model: eagerWindowReturnModel,
    driver: driveEagerWindowSettlement,
    check: checkEagerWindowSettlement,
    calibrations: [
      {
        name: `rejects stale literal completion despite a correct later window`,
        history: { constructed: `asc indexed loading both` },
        law: `eager complete window`,
        difference: `Literal true exposed rows or bounds`,
        corrupt: (trace) => {
          const ready = fact<ReadyFact>(trace, `eager ready window`)!
          return trace.map((entry) =>
            entry.checkpoint === `eager direct return`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as CallFact),
                    returned: `true`,
                    rows: ready.rows,
                    window: ready.window,
                  },
                }
              : entry,
          )
        },
      },
      {
        name: `rejects a completed receiver without its ready observation`,
        history: { constructed: `asc indexed loading both` },
        law: `eager complete window`,
        difference: `omitted its initialized-source observation`,
        corrupt: (trace) =>
          trace.filter(({ checkpoint }) => checkpoint !== `eager ready window`),
      },
      {
        name: `rejects wrong settled bounds after a legal local core load`,
        history: { constructed: receivingCalibration },
        law: `eager complete window`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `eager settled window`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as SettledFact),
                    window: { offset: 1, limit: 1 },
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects a row invented for an exhausted empty source`,
        history: { constructed: receivingCalibration },
        law: `eager complete window`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `eager settled window`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as SettledFact),
                    rows: [{ id: 1, rank: 0 }],
                  },
                }
              : entry,
          ),
      },
      ...eagerWindowSettlementConstructions.flatMap(({ name, enters }) =>
        enters.map((state) => ({
          name: `${name}: rejects omitted ${state}`,
          history: { constructed: name },
          law: `eager settled-window receiving reach`,
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.filter(
              ({ checkpoint, value }) =>
                checkpoint !== `reach` || value !== state,
            ),
        })),
      ),
    ],
  })
}
