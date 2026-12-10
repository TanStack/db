/**
 * # Joined settlement wakes Effects without changing later skipInitial timing
 *
 * ARCHITECTURE.md requires an empty joined replay to release held Effect
 * callbacks. No child row delta need announce its completion. The same contract
 * says skipInitial suppresses initial rows only. An ordinary later finite
 * refill therefore has the callback behavior of skipInitial=false.
 *
 * The two receivers below share an array query model, delta calculation,
 * callback recorder and comparison. They exercise separate boundaries: an
 * empty child's replay, and a later root refill after eager eligibility changes.
 * They check public callback prefixes at held, applied and settled cuts, with
 * no promise-reaction count or Effect startup call-stack guarantee.
 */
import { fc } from '@fast-check/vitest'
import { createCollection } from '../../src/collection/index.js'
import { createDeferred } from '../../src/deferred.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { createEffect } from '../../src/query/effect.js'
import { eq, isUndefined, not } from '../../src/query/builder/functions.js'
import { withHistoryCleanup } from '../optimistic-history-oracle.js'
import { pass, violation } from '../oracle-property.js'
import { flushPromises } from '../utils.js'
import { rowsForLoadSubset } from './pagination-fixtures.js'
import type { Collection } from '../../src/collection/index.js'
import type { Effect } from '../../src/query/effect.js'
import type { LoadSubsetOptions, SyncConfig } from '../../src/types.js'
import type { Observation } from '../oracle-property.js'

type RootRow = { id: number; rank: number; tag: string }
type Marker = { id: number }
type PublicRow = { id: number; tag: string }
type Profile = `normal` | `skip initial`
type Event = {
  type: `enter` | `update` | `exit`
  value: PublicRow
  previousValue: PublicRow | null
}
type Ledger = {
  batches: Array<Array<Event>>
  errors: Array<string>
  healthNotices: number
}
type Receiver = { profile: Profile; ledger: Ledger; effect?: Effect }
type Cut = Array<{
  profile: Profile
  events: Array<Event>
  errors: Array<string>
  disposed: boolean
}>
type Expected = Record<
  string,
  Array<{ profile: Profile; events: Array<Event> }>
>
type Request = {
  options: LoadSubsetOptions
  held: ReturnType<typeof createDeferred<void>>
  outcome: `pending` | `success` | `reject`
}
type CommonHistory = { width: 1 | 2 | 3; first: number; tag: string }
type ReplayHistory = CommonHistory & { trigger: `truncate` | `reload` }
type ReplayPlan = ReplayHistory & { requiredState: string }
type RefillPlan = CommonHistory & { requiredState: string }

const row = ({ id, tag }: PublicRow): PublicRow => ({ id, tag })
const roots = (history: CommonHistory, extra = 0): Array<RootRow> =>
  Array.from({ length: history.width + extra }, (_, rank) => ({
    id: history.first + rank,
    rank,
    tag: `${history.tag}:old:${rank}`,
  }))
const queryRows = (
  source: ReadonlyArray<RootRow>,
  markers: ReadonlyArray<number>,
  antiJoin: boolean,
  width: number,
): Array<PublicRow> => {
  // This is ordinary relational recomputation over authored facts. It knows
  // no loader state, subscription status, pending participant, or D2 operator.
  const eligible = new Set(markers)
  return source
    .filter((value) => eligible.has(value.id) !== antiJoin)
    .sort((a, b) => a.rank - b.rank || a.id - b.id)
    .slice(0, width)
    .map(row)
}
const delta = (
  before: ReadonlyArray<PublicRow>,
  after: ReadonlyArray<PublicRow>,
): Array<Event> => {
  const old = new Map(before.map((value) => [value.id, value]))
  const next = new Map(after.map((value) => [value.id, value]))
  const events: Array<Event> = []
  for (const value of before) {
    const current = next.get(value.id)
    if (!current)
      events.push({ type: `exit`, value: row(value), previousValue: null })
    else if (current.tag !== value.tag)
      events.push({
        type: `update`,
        value: row(current),
        previousValue: row(value),
      })
  }
  for (const value of after)
    if (!old.has(value.id))
      events.push({ type: `enter`, value: row(value), previousValue: null })
  return events
}
const orderedEvents = (events: ReadonlyArray<Event>) =>
  [...events].sort(
    (a, b) => a.value.id - b.value.id || a.type.localeCompare(b.type),
  )
const ledger = (): Ledger => ({ batches: [], errors: [], healthNotices: 0 })

function receive(
  root: Collection<RootRow, number>,
  markers: Collection<Marker, number>,
  width: number,
  antiJoin: boolean,
  receiver: Receiver,
): Effect {
  return createEffect<PublicRow>({
    skipInitial: receiver.profile === `skip initial`,
    query: (q) => {
      const joined = q
        .from({ root })
        .leftJoin({ marker: markers }, ({ root: value, marker }) =>
          eq(value.id, marker.id),
        )
      return joined
        .where(({ marker }) =>
          antiJoin ? isUndefined(marker.id) : not(isUndefined(marker.id)),
        )
        .orderBy(({ root: value }) => value.rank)
        .limit(width)
        .select(({ root: value }) => ({ id: value.id, tag: value.tag }))
    },
    onBatch(events) {
      receiver.ledger.batches.push(
        events.map((event) => ({
          type: event.type,
          value: row(event.value),
          previousValue:
            event.type === `update` ? row(event.previousValue) : null,
        })),
      )
    },
    onError: (error) => receiver.ledger.errors.push(error.message),
    onSourceError: (error) => receiver.ledger.errors.push(error.message),
    onHealthChange: () => receiver.ledger.healthNotices++,
  })
}

function heldRequest(options: LoadSubsetOptions): Request {
  const held = createDeferred<void>()
  const request: Request = { options, held, outcome: `pending` }
  const abort = () => held.reject(new DOMException(`obsolete`, `AbortError`))
  options.signal?.addEventListener(`abort`, abort, { once: true })
  // This passive observer does not replace the native Promise returned to
  // production. It records its actual outcome for receiving reach.
  void held.promise.then(
    () => {
      request.outcome = `success`
      options.signal?.removeEventListener(`abort`, abort)
    },
    () => {
      request.outcome = `reject`
      options.signal?.removeEventListener(`abort`, abort)
    },
  )
  return request
}
const currentRequests = (requests: ReadonlyArray<Request>) =>
  requests.filter(
    (request) =>
      request.held.isPending() && request.options.signal?.aborted === false,
  )
const cut = (
  receivers: ReadonlyArray<Receiver>,
  offsets: ReadonlyArray<number>,
): Cut =>
  receivers.map((receiver, index) => ({
    profile: receiver.profile,
    events: receiver.ledger.batches
      .slice(offsets[index] ?? 0)
      .flatMap((batch) =>
        batch.map((event) => ({
          ...event,
          value: row(event.value),
          previousValue: event.previousValue && row(event.previousValue),
        })),
      ),
    errors: [...receiver.ledger.errors],
    disposed: receiver.effect?.disposed ?? true,
  }))

const omitEvents = (
  trace: ReadonlyArray<Observation>,
  checkpoint: string,
  omittedType: Event[`type`],
) =>
  trace.map((entry) =>
    entry.checkpoint !== checkpoint
      ? entry
      : {
          ...entry,
          value: (entry.value as Cut).map((receiver) => ({
            ...receiver,
            events: receiver.events.filter(
              (event) => event.type !== omittedType,
            ),
          })),
        },
  )

function compare(
  plan: { requiredState: string },
  trace: ReadonlyArray<Observation>,
  expected: Expected,
  statement: string,
  reachLaw: string,
) {
  for (const [checkpoint, prediction] of Object.entries(expected)) {
    const observation = trace.find(
      (entry) => entry.checkpoint === checkpoint,
    )?.value
    const actual = Array.isArray(observation)
      ? (observation as Cut)
      : undefined
    const normalized = actual?.map((receiver) => ({
      profile: receiver.profile,
      events: orderedEvents(receiver.events),
    }))
    const normalizedPrediction = prediction.map((receiver) => ({
      ...receiver,
      events: orderedEvents(receiver.events),
    }))
    if (
      JSON.stringify(normalized) !== JSON.stringify(normalizedPrediction) ||
      actual?.some(
        (receiver) => receiver.errors.length > 0 || receiver.disposed,
      )
    )
      return violation(
        checkpoint,
        `Effect callback prefixes disagree with the joined settlement law.`,
        statement,
        { actual, expected: normalizedPrediction },
      )
  }
  if (
    !trace.some(
      (entry) =>
        entry.checkpoint === `reach` && entry.value === plan.requiredState,
    )
  )
    return violation(
      `joined Effect reach`,
      `The authored gate, held acquisition, applied rows, and settlement were not reached.`,
      reachLaw,
    )
  return pass
}

const replayStatement = `An empty joined-source replay releases an already-ready Effect's held root changes when its current acquisitions succeed, without requiring a child row delta.`
const replayReachLaw = `Each empty-replay construction reaches the Effect's public post-ready health callback, its configured child-only replay, a held native acquisition, a root update while held, and successful empty settlement.`
const replayState = ({
  width,
  trigger,
}: Pick<ReplayHistory, `width` | `trigger`>) =>
  `empty joined ${trigger} releases ${width} held root rows`
const replayCells = ([1, 2, 3] as const).flatMap((width) =>
  ([`truncate`, `reload`] as const).map((trigger) => ({ width, trigger })),
)
const replayRequired = new WeakMap<ReplayHistory, string>()
const replayConstructions = replayCells.flatMap((cell) =>
  Array.from({ length: 5 }, (_, index) => ({
    name: `${replayState(cell)}/${index}`,
    enters: [replayState(cell)],
    build(sample: ReplayHistory): ReplayHistory {
      const history = { ...sample, ...cell }
      replayRequired.set(history, replayState(cell))
      return history
    },
  })),
)

export const emptyJoinedReplay = {
  law: {
    statement: replayStatement,
    authority: `Live-query ARCHITECTURE.md, Ordered requests and Atomic window publication: an empty joined replay releases held Effect callbacks; normative laws 9 and 16.`,
    limits: `One indexed eager root, an empty on-demand joined child, an anti-join window of one through three rows, and a child-only truncate or reload after initial readiness. A selected root field changes while native replay acquisitions stay held. No root replay, failure recovery, provider, framework, or exact microtask count claim.`,
  },
  histories: {
    arbitrary: fc.record({
      width: fc.constantFrom(1 as const, 2 as const, 3 as const),
      trigger: fc.constantFrom(`truncate` as const, `reload` as const),
      first: fc.integer({ min: 1, max: 100 }),
      tag: fc.string({ maxLength: 16 }),
    }),
    runs: 30,
    fixedSeeds: [2326],
    states: replayCells.map(replayState),
    constructed: replayConstructions,
  },
  resolve(history: ReplayHistory): ReplayPlan {
    return {
      ...history,
      requiredState: replayRequired.get(history) ?? replayState(history),
    }
  },
  model(plan: ReplayPlan): Expected {
    const before = queryRows(roots(plan), [], true, plan.width)
    const after = before.map((value) => ({ ...value, tag: `${value.tag}:new` }))
    return {
      initial: [{ profile: `normal`, events: delta([], before) }],
      held: [{ profile: `normal`, events: [] }],
      settled: [{ profile: `normal`, events: delta(before, after) }],
    }
  },
  async driver(
    plan: ReplayPlan,
    observe: (checkpoint: string, value: unknown) => void,
  ) {
    const authored = roots(plan)
    let rootParams:
      Parameters<SyncConfig<RootRow, number>[`sync`]>[0] | undefined
    let markerParams:
      Parameters<SyncConfig<Marker, number>[`sync`]>[0] | undefined
    let markerRuns = 0
    let holding = false
    const requests: Array<Request> = []
    const root = createCollection<RootRow, number>({
      getKey: (value) => value.id,
      gcTime: 0,
      sync: {
        sync(params) {
          rootParams = params
          params.begin()
          for (const value of authored)
            params.write({ type: `insert`, value: { ...value } })
          params.commit()
          params.markReady()
        },
      },
    })
    root.createIndex((value) => value.rank, { indexType: BTreeIndex })
    const markers = createCollection<Marker, number>({
      getKey: (value) => value.id,
      syncMode: `on-demand`,
      gcTime: 0,
      sync: {
        sync(params) {
          markerParams = params
          markerRuns++
          params.markReady()
          return {
            loadSubset(options) {
              if (!holding) return true
              const request = heldRequest(options)
              requests.push(request)
              return request.held.promise
            },
          }
        },
      },
    })
    const receiver: Receiver = { profile: `normal`, ledger: ledger() }
    await withHistoryCleanup(
      async () => {
        try {
          receiver.effect = receive(root, markers, plan.width, true, receiver)
        } catch (error) {
          observe(`initial`, {
            failure: error instanceof Error ? error.message : typeof error,
          })
          return
        }
        await flushPromises()
        observe(`initial`, cut([receiver], [0]))
        const rootSync = rootParams
        const childSync = markerParams
        if (!rootSync || !childSync)
          throw new Error(`The empty replay fixture has no sync run`)
        const notices = receiver.ledger.healthNotices
        childSync.reportError(new Error(`gate witness`))
        childSync.reportHealthy()
        const gateReached =
          receiver.ledger.healthNotices > notices && !markers.health.hasErrors
        const offset = receiver.ledger.batches.length
        holding = true
        const runsBefore = markerRuns
        let reload: Promise<void> | undefined
        try {
          if (plan.trigger === `reload`) {
            reload = markers.reload()
            void reload.catch(() => {})
          } else {
            childSync.begin()
            childSync.truncate()
            await childSync.commit()
          }
        } catch (error) {
          observe(`held`, {
            failure: error instanceof Error ? error.message : typeof error,
          })
          return
        }
        await flushPromises()
        const pending = currentRequests(requests)
        rootSync.begin()
        for (const value of authored)
          rootSync.write({
            type: `update`,
            value: { ...value, tag: `${value.tag}:new` },
          })
        await rootSync.commit()
        observe(`held`, cut([receiver], [offset]))
        const heldReached =
          pending.length > 0 &&
          pending.every(
            (request) =>
              request.held.isPending() &&
              request.options.subscription?.status === `loadingSubset`,
          )
        holding = false
        for (const request of pending) request.held.resolve()
        await flushPromises()
        await reload
        await flushPromises()
        observe(`settled`, cut([receiver], [offset]))
        if (
          gateReached &&
          heldReached &&
          markers.size === 0 &&
          pending.every(
            (request) =>
              request.outcome === `success` &&
              request.options.subscription?.status === `ready`,
          ) &&
          (plan.trigger === `truncate`
            ? markerRuns === runsBefore
            : markerRuns > runsBefore)
        )
          observe(`reach`, replayState(plan))
      },
      () => [
        () => {
          holding = false
          for (const request of requests) request.held.resolve()
        },
        () => receiver.effect?.dispose(),
        () => markers.cleanup(),
        () => root.cleanup(),
      ],
    )
  },
  check: (
    plan: ReplayPlan,
    trace: ReadonlyArray<Observation>,
    expected: Expected,
  ) => compare(plan, trace, expected, replayStatement, replayReachLaw),
  calibrations: replayConstructions.flatMap(({ name }) => [
    {
      name: `${name}: missing actual empty replay reach`,
      law: replayReachLaw,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    },
    {
      name: `${name}: settled root updates suppressed`,
      law: replayStatement,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        omitEvents(trace, `settled`, `update`),
    },
  ]),
}

const refillStatement = `After initial readiness, skipInitial=true and skipInitial=false Effects deliver the same ordinary joined-window departure and finite-refill rows while the refill remains pending.`
const refillReachLaw = `Each refill construction reaches both public Effect readiness gates, an eager eligibility departure, two independent current finite non-refetch acquisitions, applied refill rows while both native Promises stay held, and their successful settlement.`
const refillState = ({ width }: Pick<CommonHistory, `width`>) =>
  `skipInitial parity through held ordinary refill at width ${width}`
const refillRequired = new WeakMap<CommonHistory, string>()
const refillConstructions = ([1, 2, 3] as const).flatMap((width) =>
  Array.from({ length: 5 }, (_, index) => ({
    name: `${refillState({ width })}/${index}`,
    enters: [refillState({ width })],
    build(sample: CommonHistory): CommonHistory {
      const history = { ...sample, width }
      refillRequired.set(history, refillState({ width }))
      return history
    },
  })),
)

export const postReadySkipInitialRefill = {
  law: {
    statement: refillStatement,
    authority: `EffectConfig.skipInitial; Live-query ARCHITECTURE.md, Mutation boundaries and initial readiness and Atomic window publication: skipInitial changes initial delivery only, while ordinary refinement retains its callback timing.`,
    limits: `Two Effects over one indexed on-demand root and one eager joined marker source, with widths one through three. After both initial gates, deleting the first eligible marker starts finite ordinary root refill. Its rows apply before native Promise settlement. Checks initial suppression and both post-ready callback prefixes; no authoritative repair, replay, provider, framework or exact reaction-count claim.`,
  },
  histories: {
    arbitrary: fc.record({
      width: fc.constantFrom(1 as const, 2 as const, 3 as const),
      first: fc.integer({ min: 1, max: 100 }),
      tag: fc.string({ maxLength: 16 }),
    }),
    runs: 30,
    fixedSeeds: [2326],
    states: ([1, 2, 3] as const).map((width) => refillState({ width })),
    constructed: refillConstructions,
  },
  resolve(history: CommonHistory): RefillPlan {
    return {
      ...history,
      requiredState: refillRequired.get(history) ?? refillState(history),
    }
  },
  model(plan: RefillPlan): Expected {
    const authored = roots(plan, 1)
    const initial = queryRows(
      authored.slice(0, plan.width),
      authored.map((value) => value.id),
      false,
      plan.width,
    )
    const markers = authored.slice(1).map((value) => value.id)
    const held = queryRows(
      authored.slice(0, plan.width),
      markers,
      false,
      plan.width,
    )
    const applied = queryRows(authored, markers, false, plan.width)
    const profiles = [`normal`, `skip initial`] as const
    return {
      initial: profiles.map((profile) => ({
        profile,
        events: profile === `normal` ? delta([], initial) : [],
      })),
      held: profiles.map((profile) => ({
        profile,
        events: delta(initial, held),
      })),
      applied: profiles.map((profile) => ({
        profile,
        events: [...delta(initial, held), ...delta(held, applied)],
      })),
      settled: profiles.map((profile) => ({
        profile,
        events: [...delta(initial, held), ...delta(held, applied)],
      })),
    }
  },
  async driver(
    plan: RefillPlan,
    observe: (checkpoint: string, value: unknown) => void,
  ) {
    const authored = roots(plan, 1)
    let rootParams:
      Parameters<SyncConfig<RootRow, number>[`sync`]>[0] | undefined
    let markerParams:
      Parameters<SyncConfig<Marker, number>[`sync`]>[0] | undefined
    let holding = false
    const requests: Array<Request> = []
    const root = createCollection<RootRow, number>({
      getKey: (value) => value.id,
      gcTime: 0,
      syncMode: `on-demand`,
      sync: {
        sync(params) {
          rootParams = params
          params.markReady()
          return {
            loadSubset(options) {
              if (holding) {
                const request = heldRequest(options)
                requests.push(request)
                return request.held.promise
              }
              params.begin()
              for (const value of rowsForLoadSubset(authored, options))
                params.write({
                  type: root.has(value.id) ? `update` : `insert`,
                  value: { ...value },
                })
              return params.commit(options.signal)
            },
          }
        },
      },
    })
    root.createIndex((value) => value.rank, { indexType: BTreeIndex })
    const markers = createCollection<Marker, number>({
      getKey: (value) => value.id,
      gcTime: 0,
      sync: {
        sync(params) {
          markerParams = params
          params.begin()
          for (const value of authored)
            params.write({ type: `insert`, value: { id: value.id } })
          params.commit()
          params.markReady()
        },
      },
    })
    const receivers: Array<Receiver> = [
      { profile: `normal`, ledger: ledger() },
      { profile: `skip initial`, ledger: ledger() },
    ]
    await withHistoryCleanup(
      async () => {
        try {
          for (const receiver of receivers)
            receiver.effect = receive(
              root,
              markers,
              plan.width,
              false,
              receiver,
            )
        } catch (error) {
          observe(`initial`, {
            failure: error instanceof Error ? error.message : typeof error,
          })
          return
        }
        await flushPromises()
        observe(`initial`, cut(receivers, [0, 0]))
        const rootSync = rootParams
        const markerSync = markerParams
        if (!rootSync || !markerSync)
          throw new Error(`The refill fixture has no sync run`)
        const notices = receivers.map(
          (receiver) => receiver.ledger.healthNotices,
        )
        markerSync.reportError(new Error(`gate witness`))
        markerSync.reportHealthy()
        const gatesReached =
          receivers.every(
            (receiver, index) =>
              receiver.ledger.healthNotices > notices[index]!,
          ) && !markers.health.hasErrors
        const offsets = receivers.map(
          (receiver) => receiver.ledger.batches.length,
        )
        holding = true
        markerSync.begin()
        markerSync.write({ type: `delete`, value: { id: plan.first } })
        await markerSync.commit()
        await flushPromises()
        const pending = currentRequests(requests)
        const finite =
          pending.length >= 2 &&
          new Set(pending.map((request) => request.options.subscription))
            .size === 2 &&
          pending.every(
            ({ options }) =>
              options.orderBy !== undefined &&
              typeof options.limit === `number` &&
              Number.isFinite(options.limit) &&
              options.limit > 0 &&
              options.refetch !== true,
          )
        observe(`held`, cut(receivers, offsets))
        const selected = new Map<number, RootRow>()
        for (const request of pending)
          for (const value of rowsForLoadSubset(authored, request.options))
            selected.set(value.id, value)
        rootSync.begin()
        for (const value of selected.values())
          rootSync.write({
            type: root.has(value.id) ? `update` : `insert`,
            value: { ...value },
          })
        await rootSync.commit()
        await flushPromises()
        observe(`applied`, cut(receivers, offsets))
        const appliedWhileHeld =
          pending.length > 0 &&
          pending.every(
            (request) =>
              request.held.isPending() &&
              request.options.signal?.aborted === false,
          ) &&
          root.has(plan.first + plan.width)
        holding = false
        for (const request of pending) request.held.resolve()
        await flushPromises()
        await flushPromises()
        observe(`settled`, cut(receivers, offsets))
        if (
          gatesReached &&
          finite &&
          appliedWhileHeld &&
          pending.every((request) => request.outcome === `success`)
        )
          observe(`reach`, refillState(plan))
      },
      () => [
        () => {
          holding = false
          for (const request of requests) request.held.resolve()
        },
        ...receivers.map((receiver) => () => receiver.effect?.dispose()),
        () => markers.cleanup(),
        () => root.cleanup(),
      ],
    )
  },
  check: (
    plan: RefillPlan,
    trace: ReadonlyArray<Observation>,
    expected: Expected,
  ) => compare(plan, trace, expected, refillStatement, refillReachLaw),
  calibrations: refillConstructions.flatMap(({ name }) => [
    {
      name: `${name}: missing actual held finite-refill reach`,
      law: refillReachLaw,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    },
    {
      name: `${name}: ordinary held departure suppressed`,
      law: refillStatement,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        omitEvents(trace, `held`, `exit`),
    },
  ]),
}
