/**
 * This oracle owns the publication law of a live-query Collection's change
 * callbacks, checked on each callback's changes against the rows visible in
 * it. It owns `CollectionChangesManager.subscribeChanges`.
 *
 * ```ts
 * liveQuery.subscribeChanges(callback, { includeInitialState: true })
 *   // → each callback's changes, applied to the previous public rows, give the rows visible in it
 *   // → an update carries the row's prior value as previousValue
 * subscription.unsubscribe() // → no later callback
 * ```
 *
 * For each live-query Collection `subscribeChanges` callback, applying its
 * change messages to the previous public rows must produce the rows visible
 * in that callback. Unsubscribing stops delivery. The Collection
 * change-message contract supplies this law. Its independent Map checker is in
 * `packages/db-collection-e2e/src/utils/notification-laws-oracle.ts`.
 *
 * The production history has one keyed row, an optional initial row, and a
 * sequence of synchronous source insert, update, delete, or empty transactions.
 * An update may write the same value as before.
 * After preload, the driver subscribes with initial state and checks the
 * callback trace after each source transaction, then checks silence after
 * unsubscribe. Synthetic multi-key histories and corruptions calibrate the
 * checker; they do not add production-path coverage. Row order, multi-key
 * production batches, and asynchronous providers are outside this owner.
 * `change-event-history-oracle.test.ts` owns direct source Collection events.
 */
import { expect } from 'vitest'
import fc from 'fast-check'
import { IR, createCollection, createLiveQueryCollection, eq } from '../src'
import { Func, PropRef, Value } from '../src/query/ir'
import { CollectionSubscription } from '../src/collection/subscription'
import {
  expectNotificationHistory,
  expectNotificationsStopped,
} from '../../db-collection-e2e/src/utils/notification-laws-oracle'
import { ScenarioLifetime } from './conformance/scenario-lifetime'
import { differs, oracleProperty, pass, violation } from './oracle-config'
import type { ChangeMessage } from '../src/types'
import type { Notification } from '../../db-collection-e2e/src/utils/notification-laws-oracle'
import type { Verdict } from './oracle-config'

type Row = { id: string; count: number }

type QueryHistory = [number | null, Array<number | null>]

// The authored single-row worlds are the expected public rows at each cut.
function queryModel([initialCount, counts]: QueryHistory): Array<Array<Row>> {
  return [initialCount, ...counts].map((count) =>
    count === null ? [] : [{ id: `owned`, count }],
  )
}

async function driveQueryHistory(
  [initialCount, counts]: QueryHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  let publish!: (next: Row | undefined) => void
  let previous: Row | undefined
  const source = createCollection<Row>({
    getKey: (row) => row.id,
    sync: {
      sync: ({ begin, write, commit, markReady }) => {
        publish = (next) => {
          begin()
          if (next) write({ type: previous ? 'update' : 'insert', value: next })
          else if (previous) write({ type: 'delete', value: previous })
          commit()
          previous = next
        }
        markReady()
      },
    },
  })
  const query = createLiveQueryCollection((q) => q.from({ row: source }))
  const callbacks: Array<Notification<Row>> = []
  const capture = (row: Row): Row => ({ id: row.id, count: row.count })
  let unsubscribe = () => {}
  const lifetime = new ScenarioLifetime()
  lifetime.defer(() => unsubscribe())
  lifetime.defer(() => query.cleanup())
  lifetime.defer(() => source.cleanup())
  await lifetime.run(async () => {
    await query.preload()
    if (initialCount !== null) publish({ id: 'owned', count: initialCount })
    const subscription = query.subscribeChanges(
      (changes) =>
        callbacks.push({
          events: changes.map(({ type, key, value, previousValue }) => ({
            type,
            key,
            value: capture(value),
            previousValue:
              previousValue === undefined ? undefined : capture(previousValue),
          })),
          rows: Array.from(query.values(), capture),
        }),
      { includeInitialState: true },
    )
    unsubscribe = () => subscription.unsubscribe()
    observe(`initial publication`, structuredClone(callbacks))
    for (const count of counts) {
      const expected = count === null ? [] : [{ id: 'owned', count }]
      publish(expected[0])
      observe(`source publication`, structuredClone(callbacks))
    }
    const archive = structuredClone(callbacks)
    unsubscribe()
    publish({ id: 'owned', count: 123 })
    observe(`unsubscribe`, { callbacks, archive })
  })
}

// Assertion forwarding is restricted to this existing checker. The original
// assertion remains its cause; runtime and cleanup errors stay driver errors.
function assertionVerdict(checkpoint: string, compare: () => void): Verdict {
  try {
    compare()
    return pass
  } catch (error) {
    if (!(error instanceof Error) || error.name !== `AssertionError`)
      throw error
    return {
      kind: `violation`,
      checkpoint,
      difference: error.message,
      law: `coherent publication`,
      cause: error,
    }
  }
}

oracleProperty({
  id: `notification-laws.query-publications`,
  law: {
    statement: `Applying each callback's changes to the previous public rows reconstructs the rows visible in that callback, and unsubscribe stops delivery.`,
    authority: `Collection change-message and subscribeChanges contracts`,
    limits: `One production row, synchronous source transactions and settled preload; no multi-key production batches, ordering or asynchronous provider claim.`,
  },
  // What this oracle owns: the gap report judges every function in the
  // Collection change-message path (subscribeChanges) by this file's generated
  // publication histories and the calibration of its Map checker.
  owns: [`src/collection/changes.ts#CollectionChangesManager.subscribeChanges`],
  histories: {
    arbitrary: fc.tuple(
      fc.option(fc.integer(), { nil: null }),
      fc.array(fc.option(fc.integer(), { nil: null }), {
        minLength: 1,
        maxLength: 12,
      }),
    ),
    runs: 30,
    fixedSeeds: [20260913],
    fixed: [
      { name: `update then delete`, history: [1, [2, null]] },
      { name: `delete initial row`, history: [1, [null]] },
    ],
  },
  model: queryModel,
  driver: driveQueryHistory,
  check: (_history, observations, expected) => {
    for (const [index, { checkpoint, value }] of observations.entries()) {
      const verdict = assertionVerdict(checkpoint, () => {
        if (checkpoint === `unsubscribe`) {
          const { callbacks, archive } = value as {
            callbacks: Array<Notification<Row>>
            archive: Array<Notification<Row>>
          }
          expectNotificationsStopped(callbacks, archive)
        } else
          expectNotificationHistory(
            [],
            value as Array<Notification<Row>>,
            expected[index]!,
          )
      })
      if (verdict.kind === `violation`) return verdict
    }
    return observations.length === expected.length + 1
      ? pass
      : violation(
          `complete history`,
          `the publication history stopped before unsubscribe`,
        )
  },
})

type World = Record<string, number>

// Synthetic histories calibrate the shared Map checker independently of the
// production driver. The final authored world supplies its expected rows.
function syntheticModel(worlds: Array<World>): Array<Row> {
  return Object.entries(worlds.at(-1)!).map(([id, count]) => ({ id, count }))
}

function driveSyntheticHistory(
  worlds: Array<World>,
  observe: (checkpoint: string, value: unknown) => void,
) {
  let before: Array<Row> = []
  const callbacks: Array<Notification<Row>> = []
  for (const world of worlds) {
    const after = Object.entries(world).map(([id, count]) => ({
      id,
      count,
    }))
    const events: Notification<Row>['events'] = [
      ...before
        .filter((row) => !(row.id in world))
        .map((value) => ({ type: 'delete', key: value.id, value })),
      ...after
        .filter(
          (row) =>
            !before.some((old) => old.id === row.id && old.count === row.count),
        )
        .map((value) => ({
          type: before.some((old) => old.id === value.id) ? 'update' : 'insert',
          key: value.id,
          value,
          previousValue: before.find((old) => old.id === value.id),
        })),
    ]
    callbacks.push({ events, rows: after })
    before = after
  }

  observe(`synthetic publications`, callbacks)
}

oracleProperty({
  id: `notification-laws.publication-histories`,
  law: {
    statement: `The shared publication checker reconstructs generated keyed worlds and rejects later delivery or an unpublished row.`,
    authority: `Collection change-message contract`,
    limits: `Synthetic multi-key checker calibration; this property does not add production-path coverage.`,
  },
  owns: [`src/collection/changes.ts#CollectionChangesManager.subscribeChanges`],
  histories: {
    arbitrary: fc.array(
      fc.dictionary(fc.constantFrom('a', 'b', 'c'), fc.integer()),
      { minLength: 1, maxLength: 8 },
    ),
    runs: 100,
    fixedSeeds: [20260913],
  },
  model: syntheticModel,
  driver: driveSyntheticHistory,
  check: (_worlds, observations, before) => {
    for (const { checkpoint, value } of observations) {
      const verdict = assertionVerdict(checkpoint, () => {
        const callbacks = value as Array<Notification<Row>>
        expectNotificationHistory([], callbacks, before)
        const archive = structuredClone(callbacks)
        expectNotificationsStopped(callbacks, archive)
        expect(() =>
          expectNotificationsStopped(
            [...callbacks, { events: [], rows: before }],
            archive,
          ),
        ).toThrow()
        const corrupted = structuredClone(callbacks)
        corrupted[0]!.rows.push({ id: 'unpublished', count: 1 })
        expect(() => expectNotificationHistory([], corrupted, before)).toThrow()
      })
      if (verdict.kind === `violation`) return verdict
    }
    return observations.length === 1
      ? pass
      : violation(`complete history`, `the synthetic history was not recorded`)
  },
})

oracleProperty({
  id: `notification-laws.corrupt-prior-values`,
  law: {
    statement: `The shared checker rejects an absent or wrong prior update value and a repeated update.`,
    authority: `Collection change-message previousValue and publication contracts`,
    limits: `Synthetic single-row update checker calibration with counts from -1000 through 1000.`,
  },
  owns: [`src/collection/changes.ts#CollectionChangesManager.subscribeChanges`],
  histories: {
    arbitrary: fc.integer({ min: -1000, max: 1000 }),
    runs: 50,
    fixedSeeds: [20260913],
  },
  model: (count) => ({
    old: { id: `owned`, count },
    next: { id: `owned`, count: count + 1 },
  }),
  driver: (count, observe) => {
    const old = { id: 'owned', count }
    const next = { id: 'owned', count: count + 1 }
    const callbacks: Array<Notification<Row>> = [
      {
        events: [{ type: 'insert', key: old.id, value: old }],
        rows: [old],
      },
      {
        events: [
          { type: 'update', key: next.id, value: next, previousValue: old },
        ],
        rows: [next],
      },
    ]

    observe(`prior-value calibration`, callbacks)
  },
  check: (_count, observations, { old, next }) => {
    for (const { checkpoint, value } of observations) {
      const verdict = assertionVerdict(checkpoint, () => {
        const callbacks = value as Array<Notification<Row>>
        expectNotificationHistory([], callbacks, [next])
        for (const previousValue of [
          undefined,
          { ...old, id: 'wrong' },
          next,
        ]) {
          const corrupted = structuredClone(callbacks)
          corrupted[1]!.events[0]!.previousValue = previousValue
          expect(() =>
            expectNotificationHistory([], corrupted, [next]),
          ).toThrow()
        }
        expect(() =>
          expectNotificationHistory([], [...callbacks, callbacks[1]!], [next]),
        ).toThrow()
      })
      if (verdict.kind === `violation`) return verdict
    }
    return observations.length === 1
      ? pass
      : violation(
          `complete history`,
          `the prior-value history was not recorded`,
        )
  },
})

/**
 * Equality-scoped subscriptions (`where(eq(field, literal))`) must isolate
 * unaffected subscribers in O(1) per change rather than broadcasting every
 * source change to all M subscriptions in O(B * M). When an update moves a row
 * from literal A to literal B, both the A subscriber (exit) and B subscriber
 * (enter) must still be notified in exact registration order.
 */
type EqualityRoutingHistory = {
  kind:
    | `single-update-fanout`
    | `bucket-move`
    | `bilinear-batch`
    | `qualified-prop-ref`
    | `throwing-value-conversion`
  subscriberCount: number
  targetIndex: number
  nextValue: number
}

type EqualityRoutingObservation = {
  notifiedSubscribers: Array<number>
  targetValues: Array<number | undefined>
  deliveredChangeCount: number
  emitEventCalls: number
  commitThrew: boolean
}

const equalityRoutingStates = [
  `single-update-fanout`,
  `bucket-move`,
  `bilinear-batch`,
  `qualified-prop-ref`,
  `throwing-value-conversion`,
] as const

oracleProperty<
  EqualityRoutingHistory,
  {
    notifiedSubscribers: Array<number>
    targetValues: Array<number | undefined>
    maxDeliveredChanges: number
    maxEmitEventCalls: number
    commitThrew: boolean
  }
>({
  id: `notification-laws.equality-subscription-routing`,
  law: {
    statement: `For every collection with M disjoint equality-scoped subscriptions (including explicitly alias-qualified PropRefs and rows with throwing value conversions), publishing B changes never throws and delivers exact enter/update/exit notifications to the matching subscriber set while calling emitEvents O(B) times with O(B) total change messages rather than O(B * M).`,
    authority: `AGENTS.md Algorithm Efficiency rule and CollectionChangesManager subscription publication contract (cross-subscriber delivery order unspecified per maintainer decision 2026-12-15).`,
    limits: `Disjoint primitive equality predicates across M=30..80 subscriptions on an eager collection, plus qualified PropRef and throwing Date.getTime() edge cases.`,
  },
  owns: [`src/collection/changes.ts`],
  histories: {
    arbitrary: fc.record({
      kind: fc.constantFrom(
        `single-update-fanout`,
        `bucket-move`,
        `bilinear-batch`,
        `qualified-prop-ref`,
        `throwing-value-conversion`,
      ),
      subscriberCount: fc.integer({ min: 30, max: 80 }),
      targetIndex: fc.integer({ min: 0, max: 29 }),
      nextValue: fc.integer({ min: 100, max: 999 }),
    }),
    runs: 35,
    fixedSeeds: [20261214],
    states: equalityRoutingStates,
    constructed: [
      {
        name: `single update across M idle equality subscribers`,
        enters: [`single-update-fanout`],
        build: (base) => ({
          ...base,
          kind: `single-update-fanout`,
          subscriberCount: 60,
          targetIndex: 5,
        }),
      },
      {
        name: `bucket move notifies both old and new group in registration order`,
        enters: [`bucket-move`],
        build: (base) => ({
          ...base,
          kind: `bucket-move`,
          subscriberCount: 60,
          targetIndex: 5,
        }),
      },
      {
        name: `bilinear batch of M updates across M equality subscribers`,
        enters: [`bilinear-batch`],
        build: (base) => ({
          ...base,
          kind: `bilinear-batch`,
          subscriberCount: 50,
        }),
      },
      {
        name: `explicitly qualified PropRef equality subscription receives matching updates`,
        enters: [`qualified-prop-ref`],
        build: (base) => ({
          ...base,
          kind: `qualified-prop-ref`,
          subscriberCount: 40,
          targetIndex: 3,
        }),
      },
      {
        name: `throwing Date.getTime() conversion isolates error and delivers to unfiltered listener`,
        enters: [`throwing-value-conversion`],
        build: (base) => ({
          ...base,
          kind: `throwing-value-conversion`,
          subscriberCount: 30,
          targetIndex: 0,
        }),
      },
    ],
  },
  model: (history) => {
    const m = history.subscriberCount
    const idx = history.targetIndex % m
    if (history.kind === `throwing-value-conversion`) {
      return {
        notifiedSubscribers: [0],
        targetValues: [history.nextValue],
        maxDeliveredChanges: 2,
        maxEmitEventCalls: 2,
        commitThrew: false,
      }
    }
    if (
      history.kind === `single-update-fanout` ||
      history.kind === `qualified-prop-ref`
    ) {
      return {
        notifiedSubscribers: [idx],
        targetValues: [history.nextValue],
        maxDeliveredChanges: 2,
        maxEmitEventCalls: 2,
        commitThrew: false,
      }
    }
    if (history.kind === `bucket-move`) {
      const dest = (idx + 1) % m
      const ordered = idx < dest ? [idx, dest] : [dest, idx]
      return {
        notifiedSubscribers: ordered,
        targetValues: [undefined, history.nextValue],
        maxDeliveredChanges: 4,
        maxEmitEventCalls: 4,
        commitThrew: false,
      }
    }
    return {
      notifiedSubscribers: Array.from({ length: m }, (_, i) => i),
      targetValues: [history.nextValue],
      // O(M) total delivered changes across all M subscribers (not O(M^2)).
      maxDeliveredChanges: m + 4,
      maxEmitEventCalls: m + 4,
      commitThrew: false,
    }
  },
  driver: async (history, observe) => {
    observe(`reach`, history.kind)
    const m = history.subscriberCount
    const idx = history.targetIndex % m
    const dest = (idx + 1) % m
    type GroupRow = { id: number; group: unknown; v: number }
    let beginFn!: () => void
    let writeFn!: (msg: {
      type: `insert` | `update` | `delete`
      value: GroupRow
    }) => void
    let commitFn!: () => void
    let markReadyFn!: () => void
    const col = createCollection<GroupRow, number>({
      id: `eq-route-${history.kind}-${m}-${idx}`,
      getKey: (r) => r.id,
      startSync: true,
      autoIndex: `off`,
      sync: {
        sync: ({ begin, write, commit, markReady }) => {
          beginFn = begin
          writeFn = write
          commitFn = commit
          markReadyFn = markReady
          return () => {}
        },
      },
    })
    const subs: Array<ReturnType<typeof col.subscribeChanges>> = []
    try {
      if (history.kind === `throwing-value-conversion`) {
        markReadyFn()
        const notifiedSubscribers: Array<number> = []
        let unfilteredValue: number | undefined
        subs.push(
          col.subscribeChanges((changes) => {
            if (changes.length > 0) {
              notifiedSubscribers.push(0)
              unfilteredValue = changes[0]!.value.v
            }
          }),
        )
        subs.push(
          col.subscribeChanges(
            (changes) => {
              if (changes.length > 0) notifiedSubscribers.push(1)
            },
            { where: (r) => eq(r.group, `match`) },
          ),
        )
        class ThrowingDate extends Date {
          override getTime(): number {
            throw new Error(`boom getTime`)
          }
        }
        let emitEventCalls = 0
        let deliveredChangeCount = 0
        let commitThrew = false
        const origEmit = Object.getOwnPropertyDescriptor(
          CollectionSubscription.prototype,
          `emitEvents`,
        )!
        Object.defineProperty(CollectionSubscription.prototype, `emitEvents`, {
          ...origEmit,
          value: function (
            this: CollectionSubscription,
            changes: Array<unknown>,
          ) {
            emitEventCalls++
            deliveredChangeCount += changes.length
            return Reflect.apply(origEmit.value, this, [changes])
          },
        })
        try {
          beginFn()
          writeFn({
            type: `insert`,
            value: {
              id: 1,
              group: new ThrowingDate(0),
              v: history.nextValue,
            },
          })
          commitFn()
        } catch {
          commitThrew = true
        } finally {
          Object.defineProperty(
            CollectionSubscription.prototype,
            `emitEvents`,
            origEmit,
          )
        }
        observe(`result`, {
          notifiedSubscribers,
          targetValues: [unfilteredValue],
          deliveredChangeCount,
          emitEventCalls,
          commitThrew,
        } satisfies EqualityRoutingObservation)
        return
      }

      beginFn()
      for (let i = 0; i < m; i++) {
        writeFn({ type: `insert`, value: { id: i + 1, group: i, v: i } })
      }
      commitFn()
      markReadyFn()

      const notifiedSubscribers: Array<number> = []
      const visibleBySub: Array<Map<number, number>> = Array.from(
        { length: m },
        () => new Map(),
      )
      for (let i = 0; i < m; i++) {
        const subIndex = i
        const sub = col.subscribeChanges(
          (changes) => {
            if (changes.length > 0) notifiedSubscribers.push(subIndex)
            const map = visibleBySub[subIndex]!
            for (const c of changes) {
              if (c.type === `delete`) map.delete(c.key)
              else map.set(c.key, c.value.v)
            }
          },
          history.kind === `qualified-prop-ref`
            ? {
                includeInitialState: true,
                whereExpression: eq(
                  new IR.PropRef([`source`, `group`], `source`),
                  new IR.Value(subIndex),
                ),
              }
            : {
                includeInitialState: true,
                where: (r) => eq(r.group, subIndex),
              },
        )
        subs.push(sub)
      }
      notifiedSubscribers.length = 0

      let emitEventCalls = 0
      let deliveredChangeCount = 0
      const origEmit = Object.getOwnPropertyDescriptor(
        CollectionSubscription.prototype,
        `emitEvents`,
      )!
      Object.defineProperty(CollectionSubscription.prototype, `emitEvents`, {
        ...origEmit,
        value: function (
          this: CollectionSubscription,
          changes: Array<unknown>,
        ) {
          emitEventCalls++
          deliveredChangeCount += changes.length
          return Reflect.apply(origEmit.value, this, [changes])
        },
      })
      try {
        beginFn()
        if (
          history.kind === `single-update-fanout` ||
          history.kind === `qualified-prop-ref`
        ) {
          writeFn({
            type: `update`,
            value: { id: idx + 1, group: idx, v: history.nextValue },
          })
        } else if (history.kind === `bucket-move`) {
          writeFn({
            type: `update`,
            value: { id: idx + 1, group: dest, v: history.nextValue },
          })
        } else {
          for (let i = 0; i < m; i++) {
            writeFn({
              type: `update`,
              value: { id: i + 1, group: i, v: history.nextValue },
            })
          }
        }
        commitFn()
      } finally {
        Object.defineProperty(
          CollectionSubscription.prototype,
          `emitEvents`,
          origEmit,
        )
      }

      const targetValues =
        history.kind === `bucket-move`
          ? [visibleBySub[idx]!.get(idx + 1), visibleBySub[dest]!.get(idx + 1)]
          : [visibleBySub[idx]!.get(idx + 1)]

      observe(`result`, {
        notifiedSubscribers,
        targetValues,
        deliveredChangeCount,
        emitEventCalls,
        commitThrew: false,
      } satisfies EqualityRoutingObservation)
    } finally {
      for (const s of subs) s.unsubscribe()
      await col.cleanup()
    }
  },
  check: (_history, trace, expected) => {
    const entry = trace.find((item) => item.checkpoint === `result`)
    if (!entry) {
      return violation(`result`, `missing result`, `equality routing delivery`)
    }
    const actual = entry.value as EqualityRoutingObservation
    if (actual.commitThrew !== expected.commitThrew) {
      return violation(
        `result.commitThrew`,
        `expected commitThrew=${String(expected.commitThrew)}, got ${String(actual.commitThrew)}`,
        `equality routing delivery`,
      )
    }
    const actualNotified = [...actual.notifiedSubscribers].sort((a, b) => a - b)
    const expectedNotified = [...expected.notifiedSubscribers].sort(
      (a, b) => a - b,
    )
    if (
      JSON.stringify(actualNotified) !== JSON.stringify(expectedNotified) ||
      JSON.stringify(actual.targetValues) !==
        JSON.stringify(expected.targetValues)
    ) {
      return violation(
        `result.delivery`,
        `delivery mismatch: notified=${JSON.stringify(actual.notifiedSubscribers)} expected=${JSON.stringify(expected.notifiedSubscribers)}, values=${JSON.stringify(actual.targetValues)} expected=${JSON.stringify(expected.targetValues)}`,
        `equality routing delivery`,
      )
    }
    if (actual.emitEventCalls > expected.maxEmitEventCalls) {
      return violation(
        `result.emitEventCalls`,
        `expected at most ${expected.maxEmitEventCalls} emitEvents calls, observed ${actual.emitEventCalls}`,
        `equality routing O(1) fan-out`,
      )
    }
    if (actual.deliveredChangeCount > expected.maxDeliveredChanges) {
      return violation(
        `result.deliveredChangeCount`,
        `expected at most ${expected.maxDeliveredChanges} delivered changes, observed ${actual.deliveredChangeCount}`,
        `equality routing O(B) batch delivery`,
      )
    }
    return pass
  },
  calibrations: [
    {
      name: `rejects missing exit/enter notification on bucket move`,
      history: {
        constructed: `bucket move notifies both old and new group in registration order`,
      },
      law: `equality routing delivery`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `result`
            ? {
                ...entry,
                value: {
                  ...(entry.value as EqualityRoutingObservation),
                  notifiedSubscribers: [],
                },
              }
            : entry,
        ),
    },
    {
      name: `rejects O(M) broadcast on single update`,
      history: {
        constructed: `single update across M idle equality subscribers`,
      },
      law: `equality routing O(1) fan-out`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `result`
            ? {
                ...entry,
                value: {
                  ...(entry.value as EqualityRoutingObservation),
                  emitEventCalls: 60,
                },
              }
            : entry,
        ),
    },
    {
      name: `rejects O(B*M) full-batch delivery`,
      history: {
        constructed: `bilinear batch of M updates across M equality subscribers`,
      },
      law: `equality routing O(B) batch delivery`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `result`
            ? {
                ...entry,
                value: {
                  ...(entry.value as EqualityRoutingObservation),
                  deliveredChangeCount: 2500,
                },
              }
            : entry,
        ),
    },
  ],
})

// The routed bucket key of an eq(ref, literal) subscription. Equality routing
// must treat these as the broadcast predicate does: NaN equals NaN, -0 equals
// 0, and 1, '1', and true stay distinct.
type RoutingPrimitive = number | string | boolean

const routingPrimitive: fc.Arbitrary<RoutingPrimitive> =
  fc.constantFrom<RoutingPrimitive>(Number.NaN, 0, -0, 1, `1`, true, `a`)

type RoutingEdgeHistory = {
  scenario:
    | `deferred-same-key-reinsert`
    | `stateful-getter-single-eval`
    | `getter-subscribes-peer`
    | `throwing-date-literal`
    | `primitive-value-updates`
  seed: number
  // Used by `primitive-value-updates`: the subscription literal, the routed
  // field's value at each write of one row (insert, then updates, then
  // delete), and whether the writes publish as one deferred batch.
  literal: RoutingPrimitive
  values: Array<RoutingPrimitive>
  batched: boolean
}

// Reach of the value-domain states: an update between two values that are
// SameValueZero-equal but differ under === (NaN) or Object.is (-0 and 0),
// while the subscription's literal names that bucket.
function primitiveValueStates(history: RoutingEdgeHistory): Array<string> {
  const states = [`primitive-value-updates`]
  const sameZero = (a: RoutingPrimitive, b: RoutingPrimitive) =>
    a === b || (a !== a && b !== b)
  // In a batch, the literal's subscriber hears of the row only through the
  // first update's previous value.
  if (
    history.batched &&
    history.values.length > 1 &&
    sameZero(history.values[0]!, history.literal) &&
    history.values.slice(1).every((v) => !sameZero(v, history.literal))
  )
    states.push(`batched-bucket-exit`)
  history.values.forEach((value, index) => {
    if (index === 0) return
    const previous = history.values[index - 1]!
    if (!sameZero(value, history.literal) || !sameZero(previous, value)) return
    if (value !== value) states.push(`nan-stays-nan-update`)
    else if (!Object.is(previous, value)) states.push(`signed-zero-update`)
  })
  return states
}

type RoutingEdgeObs = {
  routed: Array<string>
  broadcast: Array<string>
  routedThrew: boolean
  broadcastThrew: boolean
  peerEvents: number
}

oracleProperty<
  RoutingEdgeHistory,
  { parity: true; noThrow: true; peerEvents: number }
>({
  id: `notification-laws.equality-routing-edge-parity`,
  law: {
    statement: `For every primitive equality subscription, deferred same-key reinsertions, stateful nested getters, accessor-triggered peer subscriptions, and throwing equality literals behave identically to an equivalent broadcast predicate without throwing at registration.`,
    authority: `Collection causal change-message contract and single-row predicate error isolation in packages/db/src/collection/change-events.ts.`,
    limits: `Single-collection histories comparing eq(ref, literal) against equivalent or(eq(ref, literal), false) broadcast control.`,
  },
  owns: [`src/collection/changes.ts`, `src/collection/subscription.ts`],
  histories: {
    arbitrary: fc.record({
      scenario: fc.constantFrom<RoutingEdgeHistory[`scenario`]>(
        `deferred-same-key-reinsert`,
        `stateful-getter-single-eval`,
        `getter-subscribes-peer`,
        `throwing-date-literal`,
        `primitive-value-updates`,
      ),
      seed: fc.integer({ min: 1, max: 20 }),
      literal: routingPrimitive,
      values: fc.array(routingPrimitive, { minLength: 1, maxLength: 5 }),
      batched: fc.boolean(),
    }),
    runs: 25,
    fixedSeeds: [20261215],
    states: [
      `deferred-same-key-reinsert`,
      `stateful-getter-single-eval`,
      `getter-subscribes-peer`,
      `throwing-date-literal`,
      `primitive-value-updates`,
      `nan-stays-nan-update`,
      `signed-zero-update`,
      `batched-bucket-exit`,
    ],
    constructed: [
      {
        name: `deferred same-key reinsertion delivers delete then insert on routed path`,
        enters: [`deferred-same-key-reinsert`],
        build: (base): RoutingEdgeHistory => ({
          ...base,
          scenario: `deferred-same-key-reinsert`,
        }),
      },
      {
        name: `stateful nested getter evaluates once on routed path matching broadcast`,
        enters: [`stateful-getter-single-eval`],
        build: (base): RoutingEdgeHistory => ({
          ...base,
          scenario: `stateful-getter-single-eval`,
        }),
      },
      {
        name: `getter subscribing a peer during insert does not leak in-progress batch`,
        enters: [`getter-subscribes-peer`],
        build: (base): RoutingEdgeHistory => ({
          ...base,
          scenario: `getter-subscribes-peer`,
        }),
      },
      {
        name: `throwing Date literal in eq predicate does not throw on subscribeChanges`,
        enters: [`throwing-date-literal`],
        build: (base): RoutingEdgeHistory => ({
          ...base,
          scenario: `throwing-date-literal`,
        }),
      },
      {
        name: `an update keeps a NaN-routed row in the NaN bucket`,
        enters: [`primitive-value-updates`, `nan-stays-nan-update`],
        build: (base): RoutingEdgeHistory => ({
          ...base,
          scenario: `primitive-value-updates`,
          literal: Number.NaN,
          values: [...base.values.slice(0, 3), Number.NaN, Number.NaN],
        }),
      },
      {
        name: `a batched update moves a row out of the literal's bucket`,
        enters: [`primitive-value-updates`, `batched-bucket-exit`],
        build: (base): RoutingEdgeHistory => ({
          ...base,
          scenario: `primitive-value-updates`,
          literal: 1,
          values: [1, `1`, true],
          batched: true,
        }),
      },
      {
        name: `an update moves a row between -0 and 0 in the zero bucket`,
        enters: [`primitive-value-updates`, `signed-zero-update`],
        build: (base): RoutingEdgeHistory => ({
          ...base,
          scenario: `primitive-value-updates`,
          literal: base.seed % 2 === 0 ? 0 : -0,
          values: [...base.values.slice(0, 3), -0, 0],
        }),
      },
    ],
  },
  model: () => ({ parity: true, noThrow: true, peerEvents: 0 }),
  driver: async (history, observe) => {
    type EdgeRow = {
      id: number
      group?: string
      nested?: Record<string, unknown>
      v?: RoutingPrimitive
      write?: number
    }
    const runSide = async (
      wrapBroadcast: boolean,
    ): Promise<{
      events: Array<string>
      threw: boolean
      peerEvents: number
    }> => {
      let begin!: () => void
      let write!: (msg: Omit<ChangeMessage<EdgeRow, number>, `key`>) => void
      let commit!: () => void
      let markReady!: () => void
      const col = createCollection<EdgeRow, number>({
        id: `route-edge-${history.scenario}-${wrapBroadcast ? `b` : `r`}-${history.seed}`,
        getKey: (r) => r.id,
        startSync: true,
        autoIndex: `off`,
        sync: {
          sync: (ops) => {
            begin = ops.begin
            write = ops.write
            commit = ops.commit
            markReady = ops.markReady
            return () => {}
          },
        },
      })
      const events: Array<string> = []
      let peerEvents = 0
      const subs: Array<{ unsubscribe: () => void }> = []
      try {
        markReady()
        if (history.scenario === `deferred-same-key-reinsert`) {
          const baseExpr = new Func(`eq`, [
            new PropRef([`group`]),
            new Value(`a`),
          ])
          const whereExpression = wrapBroadcast
            ? new Func(`or`, [baseExpr, new Value(false)])
            : baseExpr
          subs.push(
            col.subscribeChanges(
              (batch) => {
                for (const c of batch) events.push(`${c.type}:${c.key}`)
              },
              { whereExpression },
            ),
          )
          begin()
          write({ type: `insert`, value: { id: 1, group: `a` } })
          commit()
          events.length = 0

          const deferral = (
            col as unknown as {
              _changes: {
                deferPublication: () => {
                  publish: () => void
                  discard: () => void
                }
              }
            }
          )._changes.deferPublication()
          try {
            begin()
            write({ type: `update`, value: { id: 1, group: `b` } })
            commit()
            begin()
            write({ type: `delete`, value: { id: 1, group: `b` } })
            commit()
            begin()
            write({ type: `insert`, value: { id: 1, group: `a` } })
            commit()
          } finally {
            deferral.publish()
          }
          return { events, threw: false, peerEvents }
        }

        if (history.scenario === `primitive-value-updates`) {
          const baseExpr = new Func(`eq`, [
            new PropRef([`v`]),
            new Value(history.literal),
          ])
          const whereExpression = wrapBroadcast
            ? new Func(`or`, [baseExpr, new Value(false)])
            : baseExpr
          subs.push(
            col.subscribeChanges(
              (batch) => {
                for (const c of batch) events.push(`${c.type}:${c.key}`)
              },
              { includeInitialState: false, whereExpression },
            ),
          )
          // `write` changes every write, so an update whose routed field
          // keeps its value still publishes.
          const writeRow = (
            type: `insert` | `update` | `delete`,
            index: number,
          ) => {
            begin()
            write({
              type,
              value: { id: 1, v: history.values[index]!, write: index },
            })
            commit()
          }
          // The insert publishes on its own; a batched history then publishes
          // the row's updates and delete as one deferred batch, so the row can
          // leave the literal's bucket inside a batch that repeats its key.
          writeRow(`insert`, 0)
          const deferral = history.batched
            ? (
                col as unknown as {
                  _changes: { deferPublication: () => { publish: () => void } }
                }
              )._changes.deferPublication()
            : undefined
          try {
            for (let index = 1; index < history.values.length; index++)
              writeRow(`update`, index)
            writeRow(`delete`, history.values.length - 1)
          } finally {
            deferral?.publish()
          }
          return { events, threw: false, peerEvents }
        }

        if (history.scenario === `stateful-getter-single-eval`) {
          const baseExpr = new Func(`eq`, [
            new PropRef([`nested`, `tag`]),
            new Value(`match`),
          ])
          const whereExpression = wrapBroadcast
            ? new Func(`or`, [baseExpr, new Value(false)])
            : baseExpr
          subs.push(
            col.subscribeChanges(
              (batch) => {
                for (const c of batch) events.push(`${c.type}:${c.key}`)
              },
              { includeInitialState: false, whereExpression },
            ),
          )
          let reads = 0
          const nested = {}
          Object.defineProperty(nested, `tag`, {
            enumerable: true,
            get() {
              reads++
              return reads === 1 ? `match` : `other`
            },
          })
          begin()
          write({ type: `insert`, value: { id: 1, nested } })
          commit()
          return { events, threw: false, peerEvents }
        }

        if (history.scenario === `getter-subscribes-peer`) {
          const baseExpr = new Func(`eq`, [
            new PropRef([`nested`, `tag`]),
            new Value(`match`),
          ])
          const whereExpression = wrapBroadcast
            ? new Func(`or`, [baseExpr, new Value(false)])
            : baseExpr
          subs.push(
            col.subscribeChanges(
              (batch) => {
                for (const c of batch) events.push(`${c.type}:${c.key}`)
              },
              { includeInitialState: false, whereExpression },
            ),
          )
          let subscribedPeer = false
          const nested = {}
          Object.defineProperty(nested, `tag`, {
            enumerable: true,
            get() {
              if (!subscribedPeer) {
                subscribedPeer = true
                subs.push(
                  col.subscribeChanges(
                    (batch) => {
                      peerEvents += batch.length
                    },
                    { includeInitialState: false, whereExpression },
                  ),
                )
              }
              return `match`
            },
          })
          begin()
          write({ type: `insert`, value: { id: 1, nested } })
          commit()
          return { events, threw: false, peerEvents }
        }

        const badDate = new Date(0)
        badDate.getTime = () => {
          throw new Error(`bad date literal`)
        }
        const baseExpr = new Func(`eq`, [
          new PropRef([`group`]),
          new Value(badDate),
        ])
        const whereExpression = wrapBroadcast
          ? new Func(`or`, [baseExpr, new Value(false)])
          : baseExpr
        let threw = false
        try {
          subs.push(
            col.subscribeChanges(
              (batch) => {
                for (const c of batch) events.push(`${c.type}:${c.key}`)
              },
              { includeInitialState: false, whereExpression },
            ),
          )
          begin()
          write({ type: `insert`, value: { id: 1, group: `a` } })
          commit()
        } catch {
          threw = true
        }
        return { events, threw, peerEvents }
      } finally {
        for (const s of subs) s.unsubscribe()
        await col.cleanup()
      }
    }

    const routed = await runSide(false)
    const broadcast = await runSide(true)
    if (history.scenario === `primitive-value-updates`) {
      for (const state of primitiveValueStates(history)) observe(`reach`, state)
    } else observe(`reach`, history.scenario)
    observe(`result`, {
      routed: routed.events,
      broadcast: broadcast.events,
      routedThrew: routed.threw,
      broadcastThrew: broadcast.threw,
      peerEvents: routed.peerEvents,
    } satisfies RoutingEdgeObs)
  },
  check: (_history, trace, expected) => {
    const entry = trace.find((e) => e.checkpoint === `result`)
    if (!entry) {
      return violation(`result`, `missing observation`, `routing edge parity`)
    }
    const actual = entry.value as RoutingEdgeObs
    if (actual.routedThrew || actual.broadcastThrew) {
      return violation(
        `result.threw`,
        `unexpected throw: routed=${actual.routedThrew} broadcast=${actual.broadcastThrew}`,
        `routing edge parity`,
      )
    }
    if (actual.peerEvents !== expected.peerEvents) {
      return violation(
        `result.peerEvents`,
        `expected ${expected.peerEvents} peer events, observed ${actual.peerEvents}`,
        `routing edge parity`,
      )
    }
    return (
      differs(
        `result.events`,
        `routing edge parity`,
        actual.routed,
        actual.broadcast,
      ) ?? pass
    )
  },
  calibrations: [
    {
      name: `rejects dropped same-key reinsertion on routed path`,
      history: {
        constructed: `deferred same-key reinsertion delivers delete then insert on routed path`,
      },
      law: `routing edge parity`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `result`
            ? {
                ...entry,
                value: {
                  ...(entry.value as RoutingEdgeObs),
                  routed: [`delete:1`],
                },
              }
            : entry,
        ),
    },
    {
      name: `rejects a NaN-routed update delivered twice`,
      history: {
        constructed: `an update keeps a NaN-routed row in the NaN bucket`,
      },
      law: `routing edge parity`,
      corrupt: (trace) =>
        trace.map((entry) => {
          if (entry.checkpoint !== `result`) return entry
          const value = entry.value as RoutingEdgeObs
          return {
            ...entry,
            value: { ...value, routed: [...value.broadcast, `update:1`] },
          }
        }),
    },
  ],
})
