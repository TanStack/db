import { fc, test as fcTest } from '@fast-check/vitest'
import { describe, expect, vi } from 'vitest'
import * as db from '../../src/index.js'
import { createCollection } from '../../src/collection/index.js'
import { createDeferred } from '../../src/deferred.js'
import { BasicIndex } from '../../src/indexes/basic-index.js'
import { SubsetDemandController } from '../../src/query/live/subset-demand-controller.js'
import { createEffect } from '../../src/query/effect.js'
import { LoadSubsetOperationAbortedError } from '../../src/errors.js'
import {
  createLiveQueryCollection,
  eq,
  materialize,
  queryOnce,
  toArray,
} from '../../src/query/index.js'
import { runTrace } from '../trace-runner.js'
import {
  oracleFixedSeed,
  oracleProperty,
  oraclePropertyOptions,
  oracleReplayTest,
  oracleRoute,
  oracleRouteOf,
  oracleRuns,
  pass,
  violation,
} from '../oracle-config.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../oracle-assertion-adapter.js'
import {
  captureMicrotaskErrors,
  flushPromises,
  mockSyncCollectionOptions,
  withOracleCleanup,
} from '../utils.js'
import snapshotAdmissionErrorCatalog from '../fixtures/error-site-messages.json'
import {
  expectReleaseReentryObservation,
  expectScheduledDemandObservation,
} from './includes-temporal-check-oracle.js'
import {
  correlationKeys,
  createColdPosts,
  createMutablePosts,
  createPostsWithCommentsLive,
  createRemovablePost,
  finishPreload,
  finishTemporalCleanup,
  nextCollectionId,
  startPreload,
} from './includes-temporal-support.js'
import { controlledIncludeProvider } from './ordered-include-publication-oracle.js'
import {
  controlledCachedDemandProvider,
  registerCompletedDemandRetry,
} from './includes-demand-retry-oracle.js'
import type { Observation } from '../oracle-config.js'
import type { ScheduledDemandObservation } from './includes-temporal-check-oracle.js'
import type { Collection } from '../../src/collection/index.js'
import type { CollectionSubscription } from '../../src/collection/subscription.js'
import type { DemandUpdate } from '../../src/query/live/subset-demand-controller.js'
import type { Deferred } from '../../src/deferred.js'
import type { LoadSubsetOptions } from '../../src/types.js'
import type { LazyDemandPlan } from '../../src/query/compiler/joins.js'
import type { Effect } from '../../src/query/effect.js'
import type { InitialQueryBuilder } from '../../src/query/builder/index.js'
import type { TraceDriver, TraceProjection } from '../trace-runner.js'
import type { Scheduler } from 'fast-check'
import type {
  CapturedFailure,
  Comment,
  Post,
  PreloadState,
  ProgressivePost,
  User,
} from './includes-temporal-support.js'

registerCompletedDemandRetry({
  id: 'includes-temporal.completed-demand-retry',
  owns: [
    'src/query/live/subset-demand-controller.ts#SubsetDemandController.setDemand',
  ],
  provider: controlledCachedDemandProvider(db),
})

/**
 * Current parent routes determine demand; physical coverage may contain extra
 * keys only while it still intersects that demand (ARCHITECTURE.md, Demand
 * grouping and ownership). D2, rather than another weight ledger, can collapse
 * several parent contexts onto one key. This receiver checks that boundary by
 * moving and removing parents while source rows remain installed.
 *
 * The model is a sequence of plain parent snapshots. It requires coverage of
 * every current group and forbids a retained acquisition disjoint from them.
 * It permits shared acquisitions and partial shrink, without choosing the
 * controller's segmentation. This is a synchronous controlled-adapter cut;
 * cancellation schedules and real-provider resource release have other owners.
 */
const routeDemandContexts = [`shared context`, `distinct context`] as const
type RouteDemandHistory = {
  context: (typeof routeDemandContexts)[number]
  first: number
  gap: number
}
// The WeakMap carries a builder's obligation into generated units too. It is
// harness state, not a product state or part of the row reference model.
const requiredRouteDemandState = new WeakMap<RouteDemandHistory, string>()
type RouteDemandParent = { id: number; group: number; label: string }
type RouteDemandObservation = {
  rows: Array<{ id: number; children: Array<{ id: number; label: string }> }>
  leases: Array<{ keys: Array<number>; unloads: number }>
}
const routeDemandLaw = `Current routes retain covering acquisitions, and an acquisition disjoint from every current route retires.`

oracleProperty({
  id: `includes-temporal.route-demand-ownership`,
  law: {
    statement: routeDemandLaw,
    authority: `Live-query ARCHITECTURE.md, Demand grouping and ownership, lazy-demand growth and contraction, and normative laws 10 and 13.`,
    limits: `Two parents, three distinct integer groups, shared or distinct captured parent context, and synchronous applied receipts. Checks settled rows and adapter acquisition leases, not provider transport lifetime.`,
  },
  owns: [
    `src/query/compiler/index.ts#compileQueryInternal`,
    `src/query/compiler/lazy-targets.ts#getLazyLoadTargets`,
  ],
  histories: {
    arbitrary: fc.record({
      context: fc.constantFrom(...routeDemandContexts),
      first: fc.integer({ min: -20, max: 20 }),
      gap: fc.integer({ min: 1, max: 10 }),
    }),
    runs: 20,
    fixedSeeds: [2326],
    states: routeDemandContexts,
    constructed: routeDemandContexts.flatMap((context) =>
      Array.from({ length: 5 }, (_, index) => ({
        name: `${context}/${index}`,
        enters: [context],
        build: (sample: RouteDemandHistory) => {
          const history = { ...sample, context }
          requiredRouteDemandState.set(history, context)
          return history
        },
      })),
    ),
  },
  resolve(history) {
    const { context, first, gap } = history
    const a = { id: 1, group: first, label: `first` }
    const b = {
      id: 2,
      group: first,
      label: context === `shared context` ? `first` : `second`,
    }
    const movedA = { ...a, group: first + gap }
    const movedB = { ...b, group: first + 2 * gap }
    return {
      context,
      requiredContext: requiredRouteDemandState.get(history),
      frames: [[a, b], [movedA, b], [b], [movedB], [], [a], []] satisfies Array<
        Array<RouteDemandParent>
      >,
      children: [first, first + gap, first + 2 * gap].map((group) => ({
        id: group,
        group,
      })),
    }
  },
  model({ frames, children }) {
    return frames.map((parents) => ({
      groups: parents.map(({ group }) => group),
      rows: parents.map((parent) => ({
        id: parent.id,
        children: children
          .filter(({ group }) => group === parent.group)
          .map(({ id }) => ({ id, label: parent.label })),
      })),
    }))
  },
  async driver({ context, frames, children: childRows }, observe) {
    const parents = createCollection(
      mockSyncCollectionOptions({
        id: `route-demand-parents`,
        getKey: (row: RouteDemandParent) => row.id,
        initialData: frames[0]!.map((parent) => ({ ...parent })),
      }),
    )
    const acquisitions: Array<{
      options: LoadSubsetOptions
      keys: Array<number>
      unloads: number
    }> = []
    const children = createCollection({
      id: `route-demand-children`,
      getKey: (row: { id: number; group: number }) => row.id,
      syncMode: `on-demand`,
      sync: {
        sync({ begin, write, commit, markReady }) {
          markReady()
          return {
            loadSubset(options) {
              const keys = correlationKeys([options], `group`)
              acquisitions.push({ options, keys, unloads: 0 })
              begin()
              for (const value of childRows)
                if (keys.includes(value.group) && !children.has(value.id))
                  write({ type: `insert`, value: { ...value } })
              return commit()
            },
            unloadSubset(options) {
              const acquisition = acquisitions.find(
                (entry) => entry.options === options,
              )
              if (!acquisition)
                throw new Error(`Unloading an unknown acquisition`)
              acquisition.unloads++
            },
          }
        },
      },
    })
    children.createIndex((row) => row.group, { indexType: BasicIndex })
    const construct = () =>
      createLiveQueryCollection((q) =>
        q.from({ parent: parents }).select(({ parent }) => ({
          id: parent.id,
          children: toArray(
            q
              .from({ child: children })
              .where(({ child }) => eq(child.group, parent.group))
              .select(({ child }) => ({ id: child.id, label: parent.label })),
          ),
        })),
      )
    let live: ReturnType<typeof construct> | undefined
    await withOracleCleanup(async () => {
      try {
        live = construct()
        await live.preload()
        let before = frames[0]!
        for (const [index, frame] of frames.entries()) {
          if (index > 0) {
            parents.utils.begin()
            for (const parent of before)
              if (!frame.some(({ id }) => id === parent.id))
                parents.utils.write({ type: `delete`, value: { ...parent } })
            for (const parent of frame)
              parents.utils.write({
                type: before.some(({ id }) => id === parent.id)
                  ? `update`
                  : `insert`,
                value: { ...parent },
              })
            await parents.utils.commit()
            await flushPromises()
          }
          observe(`settled/${index}`, {
            rows: live.toArray
              .map(({ id, children: rows }) => ({
                id,
                children: rows.map(({ id: childId, label }) => ({
                  id: childId,
                  label,
                })),
              }))
              .sort((a, b) => a.id - b.id),
            leases: acquisitions.map(({ keys, unloads }) => ({
              keys: [...keys],
              unloads,
            })),
          } satisfies RouteDemandObservation)
          before = frame
        }
        if (acquisitions.length > 0 && live.size === 0)
          observe(`reach`, context)
      } catch (error) {
        observe(
          `query failure`,
          error instanceof Error ? error.message : String(error),
        )
      }
    }, [
      () => live?.cleanup(),
      () => parents.cleanup(),
      () => children.cleanup(),
    ])
  },
  check({ context, frames, requiredContext }, trace, expected) {
    const failure = trace.find(
      ({ checkpoint }) => checkpoint === `query failure`,
    )
    if (failure)
      return violation(
        failure.checkpoint,
        `A legal route history failed.`,
        routeDemandLaw,
        { actual: failure.value, expected: `successful materialization` },
      )
    for (const [index, frame] of expected.entries()) {
      const actual = trace.find(
        ({ checkpoint }) => checkpoint === `settled/${index}`,
      )?.value as RouteDemandObservation | undefined
      const active = actual?.leases.filter(({ unloads }) => unloads === 0) ?? []
      if (
        !actual ||
        JSON.stringify(actual.rows) !== JSON.stringify(frame.rows) ||
        actual.leases.some(({ unloads }) => unloads > 1) ||
        active.some(
          ({ keys }) => !keys.some((key) => frame.groups.includes(key)),
        ) ||
        frame.groups.some(
          (key) => !active.some(({ keys }) => keys.includes(key)),
        )
      )
        return violation(
          `settled/${index}`,
          `Rows or retained acquisition leases disagree with current routes.`,
          routeDemandLaw,
          {
            actual,
            expected: {
              rows: frame.rows,
              coveredGroups: frame.groups,
              noDisjointAcquisition: true,
            },
          },
        )
    }
    return trace.some(
      ({ checkpoint, value }) =>
        checkpoint === `reach` && value === (requiredContext ?? context),
    )
      ? pass
      : violation(
          `reach`,
          `The route history did not finish its retirement.`,
          routeDemandLaw,
          { actual: trace, expected: frames.length },
        )
  },
  calibrations: routeDemandContexts.flatMap((context) => [
    {
      name: `${context}: rejects a disjoint retained acquisition`,
      law: routeDemandLaw,
      history: { constructed: `${context}/0` },
      corrupt: (trace) =>
        trace.map((event) =>
          event.checkpoint === `settled/4`
            ? {
                ...event,
                value: {
                  ...(event.value as RouteDemandObservation),
                  leases: [{ keys: [999], unloads: 0 }],
                },
              }
            : event,
        ),
    },
    {
      name: `${context}: rejects missing retirement reach`,
      law: routeDemandLaw,
      history: { constructed: `${context}/0` },
      corrupt: (trace) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    },
  ]),
})

/**
 * A changed parent context can keep the same source key. It still updates the
 * current route, and cannot hide failed source coverage from the demand plane.
 * ARCHITECTURE.md's Replay participants and failure requires a failed lazy
 * demand to be retried while a sibling replay holds publication. Its healthy
 * counterpart retains an already pending acquisition instead of starting one
 * for each context value.
 *
 * The independent model uses only the authored parent, its two child keys and
 * the failed/held response schedule. One include initially has no satisfiable
 * demand. A sibling include of the same source then holds a truncate replay
 * while that first include gains its key. Change its captured label without
 * changing that key, and inspect requests before allowing any success. This
 * crosses the real compiler, controller, subscription and Collection receiver;
 * provider transport sharing and other framework receivers are outside it.
 */
const contextRetryStates = [`failed coverage`, `healthy held coverage`] as const
type ContextRetryHistory = {
  state: (typeof contextRetryStates)[number]
  first: number
  gap: number
  label: string
}
const requiredContextRetry = new WeakMap<ContextRetryHistory, string>()
type ContextRetryRows = Array<{
  id: number
  children: Array<{ id: number; label: string }>
  peers: Array<{ id: number }>
}>
type ContextRetryObservation = {
  rows: ContextRetryRows
  primaryRequests: number
  siblingPending: boolean
  retainedHealthyPrimary: boolean | undefined
}
const contextRetryLaw = `A context-only route change preserves a healthy pending acquisition and cannot suppress retry of failed coverage while a sibling replay holds publication.`

oracleProperty({
  id: `includes-temporal.context-only-retry`,
  law: {
    statement: contextRetryLaw,
    authority: `Live-query ARCHITECTURE.md, Route-context transport; Source cancellation and applied settlement; Replay participants and failure; normative laws 9, 10 and 16.`,
    limits: `One ready unwindowed Collection query, two includes of one controlled on-demand source, one null-to-key demand change, one captured-label change, and held versus rejected primary acquisition. Checks request admission and public rows before and after applied settlement.`,
  },
  owns: [
    `src/query/compiler/index.ts#compileQueryInternal`,
    `src/query/live/collection-subscriber.ts#CollectionSubscriber.setDemand`,
  ],
  histories: {
    arbitrary: fc.record({
      state: fc.constantFrom(...contextRetryStates),
      first: fc.integer({ min: 1, max: 30 }),
      gap: fc.integer({ min: 1, max: 10 }),
      label: fc.string({ maxLength: 8 }),
    }),
    runs: 12,
    fixedSeeds: [2326],
    states: contextRetryStates,
    constructed: contextRetryStates.flatMap((state) =>
      Array.from({ length: 5 }, (_, index) => ({
        name: `${state}/${index}`,
        enters: [state],
        build(sample: ContextRetryHistory) {
          const history = { ...sample, state }
          requiredContextRetry.set(history, state)
          return history
        },
      })),
    ),
  },
  resolve(history) {
    return { ...history, required: requiredContextRetry.get(history) }
  },
  model({ state, first, gap, label }) {
    const prior: ContextRetryRows = [
      { id: 1, children: [], peers: [{ id: first + gap }] },
    ]
    return {
      held: {
        rows: prior,
        primaryRequests: state === `failed coverage` ? 2 : 1,
        siblingPending: true,
        retainedHealthyPrimary:
          state === `healthy held coverage` ? true : undefined,
      },
      settled: [
        {
          id: 1,
          children: [{ id: first, label: `after:${label}` }],
          peers: [{ id: first + gap }],
        },
      ] satisfies ContextRetryRows,
    }
  },
  async driver({ state, first, gap, label }, observe) {
    type Parent = {
      id: number
      group: number | null
      peer: number
      label: string
    }
    const before: Parent = { id: 1, group: null, peer: first + gap, label }
    const parents = createCollection(
      mockSyncCollectionOptions({
        id: nextCollectionId(`context-retry-parent`),
        getKey: (row: Parent) => row.id,
        initialData: [before],
      }),
    )
    const sibling = createDeferred<void>()
    const primary = createDeferred<void>()
    const retried = createDeferred<void>()
    const failure = new Error(`context-only demand failed`)
    void primary.promise.catch(() => {})
    const requests: Array<{ key: number; signal?: AbortSignal }> = []
    let holding = false
    let truncate!: () => true | Promise<void>
    const children = createCollection({
      id: nextCollectionId(`context-retry-child`),
      getKey: (row: { id: number; group: number }) => row.id,
      syncMode: `on-demand`,
      autoIndex: `eager`,
      defaultIndexType: BasicIndex,
      sync: {
        sync({ begin, truncate: clear, write, commit, markReady }) {
          markReady()
          truncate = () => {
            begin()
            clear()
            return commit()
          }
          return {
            async loadSubset(options) {
              const keys = correlationKeys([options], `group`)
              for (const key of keys)
                requests.push({ key, signal: options.signal })
              if (holding) {
                if (keys.includes(first + gap)) await sibling.promise
                else {
                  const count = requests.filter(
                    ({ key }) => key === first,
                  ).length
                  await (count === 1 ? primary.promise : retried.promise)
                }
              }
              if (options.signal?.aborted) return
              begin()
              for (const group of keys)
                if (!children.has(group))
                  write({ type: `insert`, value: { id: group, group } })
              await commit()
            },
          }
        },
      },
    })
    const live = createLiveQueryCollection((q) =>
      q.from({ parent: parents }).select(({ parent }) => ({
        id: parent.id,
        children: toArray(
          q
            .from({ child: children })
            .where(({ child }) => eq(child.group, parent.group))
            .select(({ child }) => ({ id: child.id, label: parent.label })),
        ),
        peers: toArray(
          q
            .from({ peer: children })
            .where(({ peer }) => eq(peer.group, parent.peer))
            .select(({ peer }) => ({ id: peer.id })),
        ),
      })),
    )
    const rows = (): ContextRetryRows =>
      live.toArray.map(({ id, children: values, peers }) => ({
        id,
        children: values.map(({ id: childId, label: value }) => ({
          id: childId,
          label: value,
        })),
        peers: peers.map(({ id: peerId }) => ({ id: peerId })),
      }))
    await withOracleCleanup(async () => {
      await live.preload()
      holding = true
      await truncate()
      await flushPromises()
      parents.utils.begin()
      parents.utils.write({
        type: `update`,
        value: { ...before, group: first },
      })
      await parents.utils.commit()
      await flushPromises()
      const initialPrimary = requests.find(({ key }) => key === first)
      if (state === `failed coverage`) primary.reject(failure)
      await flushPromises()
      observe(`before context change`, {
        primaryRequests: requests.filter(({ key }) => key === first).length,
      })
      parents.utils.begin()
      parents.utils.write({
        type: `update`,
        value: { ...before, group: first, label: `after:${label}` },
      })
      await parents.utils.commit()
      await flushPromises()
      observe(`held`, {
        rows: rows(),
        primaryRequests: requests.filter(({ key }) => key === first).length,
        siblingPending: sibling.isPending(),
        retainedHealthyPrimary:
          state === `healthy held coverage`
            ? initialPrimary?.signal?.aborted === false
            : undefined,
      } satisfies ContextRetryObservation)
      if (
        initialPrimary?.signal !== undefined &&
        requests.some(
          ({ key, signal }) => key === first + gap && !signal?.aborted,
        ) &&
        sibling.isPending() &&
        (state === `healthy held coverage`
          ? primary.isPending()
          : !primary.isPending())
      )
        observe(`reach`, state)
      sibling.resolve()
      primary.resolve()
      retried.resolve()
      await flushPromises()
      observe(`settled`, rows())
    }, [
      () => {
        sibling.resolve()
        primary.resolve()
        retried.resolve()
      },
      () => live.cleanup(),
      () => parents.cleanup(),
      () => children.cleanup(),
    ])
  },
  check({ state, required }, trace, expected) {
    for (const checkpoint of [`held`, `settled`] as const) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(expected[checkpoint]))
        return violation(
          checkpoint,
          `The context-only route update lost its demand or replaced healthy work.`,
          contextRetryLaw,
          { actual, expected: expected[checkpoint] },
        )
    }
    return trace.some(
      ({ checkpoint, value }) =>
        checkpoint === `reach` && value === (required ?? state),
    )
      ? pass
      : violation(
          `reach`,
          `The sibling-held context change did not occur.`,
          contextRetryLaw,
        )
  },
  calibrations: contextRetryStates.flatMap((state) => [
    {
      name: `${state}: rejects missing context-change reach`,
      law: contextRetryLaw,
      history: { constructed: `${state}/0` },
      corrupt: (trace) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    },
    {
      name: `${state}: rejects the wrong acquisition count`,
      law: contextRetryLaw,
      history: { constructed: `${state}/0` },
      corrupt: (trace) =>
        trace.map((event) =>
          event.checkpoint === `held`
            ? {
                ...event,
                value: {
                  ...(event.value as ContextRetryObservation),
                  primaryRequests: 99,
                },
              }
            : event,
        ),
    },
  ]),
})

// The controller receives applied subset receipts and reports key outcomes to
// its query. Any callback can change the demand before the next key is judged.
// Read this boundary directly because a query health tree can deduplicate two
// key errors with the same cause and hide which key received the stale result.
const outcomeReentry = ['retire-on-error', 'replace-on-success'] as const
type OutcomeReentry = (typeof outcomeReentry)[number]
type OutcomeHistory = { reentry: OutcomeReentry; first: number; count: number }

oracleProperty({
  id: 'includes-temporal.key-outcome-reentry',
  law: {
    statement:
      'A key outcome can reenter demand admission. A retired acquisition can decide no later key in the callback sequence.',
    authority:
      'Live-query ARCHITECTURE.md, stale demand and request error laws 6 and 16. The controller gives each needed key to its current acquisition.',
    limits:
      'A real on-demand subscription, one multi-key receipt, and retirement or replacement requested from its first key callback.',
  },
  owns: [
    'src/query/live/subset-demand-controller.ts#SubsetDemandController.recordOutcome',
  ],
  histories: {
    arbitrary: fc.record({
      reentry: fc.constantFrom(...outcomeReentry),
      first: fc.integer({ min: 1, max: 20 }),
      count: fc.integer({ min: 2, max: 4 }),
    }),
    runs: 8,
    fixedSeeds: [2326],
    states: outcomeReentry,
    constructed: outcomeReentry.map((reentry) => ({
      name: reentry,
      enters: [reentry],
      build: (sample: OutcomeHistory) => ({ ...sample, reentry }),
    })),
  },
  resolve: (history) => history,
  model: ({ reentry }) => ({
    outcomes: [reentry === 'retire-on-error' ? 'own-error' : 'success'],
    receipt: reentry === 'retire-on-error' ? 'own-error' : 'success',
  }),
  async driver({ reentry, first, count }, observe) {
    const keys = Array.from({ length: count }, (_, index) => first + index)
    const tail = keys.at(-1)!
    const failure = new Error('multi-key demand failed')
    const held = createDeferred<void>()
    const successor = createDeferred<void>()
    const requests: Array<{ keys: Array<number>; signal?: AbortSignal }> = []
    const retires = reentry === 'retire-on-error'
    const comments = createCollection<Comment>({
      getKey: (row) => row.id,
      syncMode: 'on-demand',
      autoIndex: 'eager',
      defaultIndexType: BasicIndex,
      sync: {
        sync({ markReady }) {
          markReady()
          return {
            loadSubset(options) {
              requests.push({
                keys: correlationKeys([options], 'postId'),
                signal: options.signal,
              })
              if (!retires && requests.length === 1) return true
              return requests.length === (retires ? 1 : 2)
                ? held.promise
                : successor.promise
            },
          }
        },
      },
    })
    const subscription = comments.subscribeChanges(() => {}, {
      includeInitialState: false,
    })
    const plan: LazyDemandPlan = {
      id: 'key-outcome',
      path: ['postId'],
      collectionId: comments.id,
      initialKeys: new Set(),
      SubsetDemandController,
    }
    const outcomes: Array<string> = []
    let delivering = false
    const callback = { changedDemand: false }
    let changingDemand = false
    const controller = new SubsetDemandController((_planId, _key, error) => {
      // Changes to the authored demand clear the retired keys themselves.
      // Record only outcomes produced by the delivered old receipt.
      if (!delivering || changingDemand) return
      outcomes.push(
        error === undefined
          ? 'success'
          : error === failure
            ? 'own-error'
            : 'other-error',
      )
      if (callback.changedDemand) return
      callback.changedDemand = true
      changingDemand = true
      try {
        const next = controller.setDemand(
          subscription,
          plan,
          new Set(retires ? [] : [tail]),
        )
        if (next.ready instanceof Promise) void next.ready.catch(() => {})
      } finally {
        changingDemand = false
      }
    })
    try {
      if (!retires)
        controller.setDemand(subscription, plan, new Set([first - 1]))
      const update = controller.setDemand(subscription, plan, new Set(keys))
      const request = requests.at(-1)
      const active =
        request?.keys.length === keys.length &&
        keys.every((key) => request.keys.includes(key)) &&
        !request.signal?.aborted
      const receipt = Promise.resolve(update.ready).then(
        () => 'success',
        (error: unknown) => (error === failure ? 'own-error' : 'other-error'),
      )
      delivering = true
      if (retires) held.reject(failure)
      else held.resolve()
      const result = await receipt
      delivering = false
      if (
        active &&
        callback.changedDemand &&
        (retires || requests.at(-1)?.keys.join() === String(tail))
      )
        observe('reach', reentry)
      observe('delivered outcome', { outcomes, receipt: result })
    } finally {
      held.resolve()
      successor.resolve()
      controller.clear()
      subscription.unsubscribe()
      await comments.cleanup()
    }
  },
  check({ reentry }, trace, expected) {
    const actual = trace.find(
      (event) => event.checkpoint === 'delivered outcome',
    )?.value
    return JSON.stringify(actual) === JSON.stringify(expected) &&
      trace.some(
        (event) => event.checkpoint === 'reach' && event.value === reentry,
      )
      ? pass
      : violation(
          'delivered outcome',
          'a retired acquisition continued judging its keys',
          'current key outcome ownership',
          { actual, expected },
        )
  },
})

// A provider may reenter demand admission before returning from loadSubset.
// The cancellation signal is the provider's authority to apply its rows.
// Observe it after retirement returns, while the original load is still on
// the stack. An otherwise identical active request serves as the control.
// Repeating the same keys at that cut leaves that acquisition responsible for
// the original consumer's pending receipt.
const startingDemandStates = [
  'active-at-return',
  'retired-at-return',
  'same keys requested during acquisition',
  'adapter retires the subscription',
] as const
const startingDemandLaw =
  'Retiring a starting demand aborts it before provider return and supersedes its admission. Repeating its keys preserves the original admission and receipt. An acquisition interrupted by subscription teardown cannot admit readiness or publish rows.'

oracleProperty({
  id: 'includes-temporal.starting-demand-retirement',
  law: {
    statement: startingDemandLaw,
    authority:
      'Live-query ARCHITECTURE.md, Source cancellation and applied settlement and laws 6, 7, 9, and 10. LoadSubsetOptions defines the subscription lifecycle during acquisition.',
    limits:
      'A controlled on-demand provider and a real Collection subscription. One keyed request reenters its own demand controller during loadSubset.',
  },
  owns: [
    'src/query/live/subset-demand-controller.ts#SubsetDemandController.setDemand',
    'src/query/live/subset-demand-controller.ts#startSegment',
  ],
  histories: {
    arbitrary: fc.record({
      state: fc.constantFrom(...startingDemandStates),
      keys: fc.uniqueArray(fc.integer({ min: 1, max: 20 }), {
        minLength: 1,
        maxLength: 4,
      }),
    }),
    runs: 8,
    fixedSeeds: [2326],
    states: startingDemandStates,
    constructed: startingDemandStates.map((state) => ({
      name: state,
      enters: [state],
      build: (sample: { keys: ReadonlyArray<number> }) => ({
        keys: [...sample.keys],
        state,
      }),
    })),
  },
  resolve: (history) => history,
  model({ state, keys }) {
    const tornDown = state === 'adapter retires the subscription'
    const cancelled = tornDown || state === 'retired-at-return'
    const repeated = state === 'same keys requested during acquisition'
    const requested = [...keys].sort((a, b) => a - b)
    const applied = cancelled ? [] : requested
    return {
      cancelled,
      originalAccepted: tornDown ? null : !cancelled,
      admissionFailure: tornDown ? 'error' : null,
      repeatedAccepted: repeated ? false : null,
      subscribers: tornDown ? 0 : 1,
      requested,
      applied,
      delivered: applied,
      originalReceipt: repeated
        ? {
            held: { outcome: 'pending', applied: [] },
            settled: { outcome: 'fulfilled', applied },
          }
        : null,
    }
  },
  async driver({ state, keys }, observe) {
    const controller = new SubsetDemandController()
    const requests: Array<Array<number>> = []
    const releaseResponse = createDeferred<void>()
    const repeats = state === 'same keys requested during acquisition'
    let cancelled: boolean | undefined
    let originalAccepted: boolean | null = null
    let admissionFailure: 'error' | 'non-Error' | null = null
    let repeatedAccepted: boolean | null = null
    const comments = createCollection<Comment, number>({
      getKey: (row) => row.id,
      syncMode: 'on-demand',
      autoIndex: 'eager',
      defaultIndexType: BasicIndex,
      sync: {
        sync({ begin, write, commit, markReady }) {
          markReady()
          return {
            loadSubset(options) {
              const requested = correlationKeys([options], 'postId')
              requests.push(requested)
              if (repeats && requests.length === 1) {
                const repeated = controller.setDemand(
                  subscription,
                  plan,
                  new Set([...keys].reverse()),
                )
                repeatedAccepted = repeated.changed
                void Promise.resolve(repeated.ready).catch(() => undefined)
              }
              const retired =
                state === 'retired-at-return'
                  ? controller.setDemand(subscription, plan, new Set())
                  : undefined
              const tearsDown = state === 'adapter retires the subscription'
              if (tearsDown && options.subscription === subscription)
                subscription.unsubscribe()
              cancelled = options.signal?.aborted === true
              if (
                (!retired || retired.empty) &&
                requested.length > 0 &&
                (!tearsDown || (cancelled && comments.subscriberCount === 0))
              )
                observe('reach', state)
              if (cancelled) return true
              const apply = () => {
                if (options.signal?.aborted) return true
                begin()
                for (const postId of requested)
                  write({
                    type: 'insert',
                    value: { id: postId, postId, body: '' },
                  })
                return commit()
              }
              return repeats
                ? releaseResponse.promise.then(async () => {
                    await apply()
                  })
                : apply()
            },
          }
        },
      },
    })
    const delivered = new Set<number>()
    const subscription = comments.subscribeChanges(
      (changes) => {
        for (const change of changes) {
          if (change.type === 'delete') delivered.delete(change.key)
          else delivered.add(change.key)
        }
      },
      { includeInitialState: false },
    )
    const plan: LazyDemandPlan = {
      id: 'starting-demand',
      path: ['postId'],
      collectionId: comments.id,
      initialKeys: new Set(),
      SubsetDemandController,
    }
    const applied = () => [...comments.base.keys()].sort((a, b) => a - b)
    try {
      let receipt = { outcome: 'pending', applied: applied() }
      try {
        const update = controller.setDemand(subscription, plan, new Set(keys))
        originalAccepted = update.changed
        void Promise.resolve(update.ready).then(
          () => (receipt = { outcome: 'fulfilled', applied: applied() }),
          () => (receipt = { outcome: 'rejected', applied: applied() }),
        )
      } catch (error) {
        admissionFailure = error instanceof Error ? 'error' : 'non-Error'
      }
      await flushPromises()
      const held = { outcome: receipt.outcome, applied: applied() }
      releaseResponse.resolve()
      if (repeats) await flushPromises()
      observe('starting acquisition outcome', {
        cancelled,
        originalAccepted,
        admissionFailure,
        repeatedAccepted,
        subscribers: comments.subscriberCount,
        requested: requests.flat().sort((a, b) => a - b),
        applied: applied(),
        delivered: [...delivered].sort((a, b) => a - b),
        originalReceipt: repeats ? { held, settled: receipt } : null,
      })
    } finally {
      releaseResponse.resolve()
      controller.clear()
      subscription.unsubscribe()
      await comments.cleanup()
    }
  },
  check({ state }, trace, expected) {
    const checkpoint = 'starting acquisition outcome'
    const actual = trace.find((event) => event.checkpoint === checkpoint)?.value
    return JSON.stringify(actual) === JSON.stringify(expected) &&
      trace.some(
        (event) => event.checkpoint === 'reach' && event.value === state,
      )
      ? pass
      : violation(
          checkpoint,
          'the admission, acquisition signal, receipt or applied rows differed',
          startingDemandLaw,
          { actual, expected },
        )
  },
  calibrations: [
    {
      name: 'rejects missing same-key acquisition reentry',
      law: startingDemandLaw,
      history: { constructed: 'same keys requested during acquisition' },
      corrupt: (trace) =>
        trace.filter(({ checkpoint }) => checkpoint !== 'reach'),
    },
  ],
})

/**
 * A snapshot's return value and result callback jointly admit a replacement.
 * Inject a contradictory collaborator response at that boundary. The older
 * lease must stay intact until a valid replacement has an applied receipt.
 * The frozen error-site catalog supplies the diagnostic independently of the
 * controller. Controlled build environments also distinguish the intended
 * invariant Error from a missing-process TypeError; both reject the call, but
 * only the former explains the actual collaborator contradiction.
 */
const snapshotAdmissionStates = [
  'accepted snapshot',
  'rejected snapshot with receipt',
  'accepted snapshot without receipt',
] as const
const snapshotAdmissionEnvironments = [
  'development',
  'production',
  'without process',
] as const
type SnapshotAdmissionHistory = {
  state: (typeof snapshotAdmissionStates)[number]
  environment: (typeof snapshotAdmissionEnvironments)[number]
  first: number
  count: number
}
const snapshotAdmissionEnvironmentState = ({
  state,
  environment,
}: Pick<SnapshotAdmissionHistory, 'state' | 'environment'>) =>
  `${state} in ${environment}`
const snapshotAdmissionCells = snapshotAdmissionStates.flatMap((state) =>
  snapshotAdmissionEnvironments.map((environment) => ({ state, environment })),
)
const requiredSnapshotAdmission = new WeakMap<
  SnapshotAdmissionHistory,
  ReadonlyArray<string>
>()
const snapshotAdmissionConstructions = [
  ...snapshotAdmissionStates.map((state) => ({
    name: state,
    enters: [state],
    build(sample: SnapshotAdmissionHistory) {
      const history = { ...sample, state }
      requiredSnapshotAdmission.set(history, [state])
      return history
    },
  })),
  ...snapshotAdmissionCells.map((cell) => ({
    name: snapshotAdmissionEnvironmentState(cell),
    enters: [snapshotAdmissionEnvironmentState(cell)],
    build(sample: SnapshotAdmissionHistory) {
      const history = { ...sample, ...cell }
      requiredSnapshotAdmission.set(history, [
        snapshotAdmissionEnvironmentState(cell),
      ])
      return history
    },
  })),
]
const snapshotAdmissionLaw =
  'Contradictory replacement admission fails before linking coverage, releasing an established acquisition, or reporting readiness.'

oracleProperty({
  id: 'includes-temporal.snapshot-admission',
  law: {
    statement: snapshotAdmissionLaw,
    authority:
      'Live-query ARCHITECTURE.md, Source cancellation and applied settlement and laws 7 and 10. The snapshot return and receipt jointly establish admission. The frozen error 159 catalog entry and the production-message maintainer decision described by production-error-messages-oracle.test.ts fix the invariant diagnostic.',
    limits:
      'One controller with established overlapping coverage. A test subscription injects the two contradictory admission outcomes in controlled development, production and unbundled missing-process environments. No real-browser or recovery claim.',
  },
  owns: [
    'src/query/live/subset-demand-controller.ts#SubsetDemandController.setDemand',
    'src/query/live/subset-demand-controller.ts#startSegment',
  ],
  histories: {
    arbitrary: fc.record({
      state: fc.constantFrom(...snapshotAdmissionStates),
      environment: fc.constantFrom(...snapshotAdmissionEnvironments),
      first: fc.integer({ min: 1, max: 50 }),
      count: fc.integer({ min: 2, max: 4 }),
    }),
    runs: 8,
    fixedSeeds: [2326],
    states: [
      ...snapshotAdmissionStates,
      ...snapshotAdmissionCells.map(snapshotAdmissionEnvironmentState),
    ],
    constructed: snapshotAdmissionConstructions,
  },
  resolve: (history) => ({
    ...history,
    requiredStates: requiredSnapshotAdmission.get(history) ?? [],
  }),
  model({ state, environment, first, count }) {
    const established = Array.from(
      { length: count },
      (_, index) => first + index,
    )
    const accepted = state === 'accepted snapshot'
    return {
      initial: { ready: true, failure: null },
      replacement: {
        acquisitions: [established, established.map((key) => key + 1)],
        outcome: accepted ? 'ready' : 'error',
        failure: accepted
          ? null
          : {
              name: 'Error',
              message:
                environment === 'development'
                  ? snapshotAdmissionErrorCatalog['159'].template
                  : 'TanStack DB error 159: https://tanstack.com/db/latest/docs/errors#error-159',
            },
        linked: accepted,
        establishedActive: !accepted,
        released: accepted ? [established] : [],
      },
    }
  },
  driver({ state, environment, first, count }, observe) {
    const established = Array.from(
      { length: count },
      (_, index) => first + index,
    )
    const replacement = established.map((key) => key + 1)
    const acquisitions: Array<{
      keys: Array<number>
      signal?: AbortSignal
    }> = []
    const released: Array<Array<number>> = []
    let linked = false
    let establishedReady = false
    const subscription = {
      requestSnapshot(
        options: Parameters<CollectionSubscription['requestSnapshot']>[0],
      ) {
        if (!options) throw new Error('missing snapshot options')
        const keys = correlationKeys([options], 'postId')
        acquisitions.push({ keys, signal: options.signal })
        const initial = acquisitions.length === 1
        const accepted = initial || state !== 'rejected snapshot with receipt'
        const receipt =
          initial || state !== 'accepted snapshot without receipt'
            ? options.onLoadSubsetResult
            : undefined
        receipt?.(
          true,
          { where: options.where, signal: options.signal },
          () => {},
        )
        if (
          !initial &&
          establishedReady &&
          keys.join() === replacement.join() &&
          acquisitions[0]?.signal?.aborted === false &&
          accepted === (state !== 'rejected snapshot with receipt') &&
          (receipt !== undefined) ===
            (state !== 'accepted snapshot without receipt') &&
          (environment === 'without process'
            ? typeof process === 'undefined'
            : process.env.NODE_ENV === environment)
        ) {
          observe('reach', state)
          observe(
            'reach',
            snapshotAdmissionEnvironmentState({ state, environment }),
          )
        }
        return accepted
      },
      replaceSnapshots() {
        linked = true
      },
      releaseSnapshot(
        ...wheres: Parameters<CollectionSubscription['releaseSnapshot']>
      ) {
        for (const where of wheres)
          released.push(correlationKeys([{ where }], 'postId'))
      },
    } as unknown as CollectionSubscription
    const controller = new SubsetDemandController()
    const plan: LazyDemandPlan = {
      id: 'snapshot-admission',
      path: ['postId'],
      collectionId: 'snapshot-admission',
      initialKeys: new Set(),
      SubsetDemandController,
    }
    try {
      let initialFailure: { name: string; message: string } | null = null
      try {
        const original = controller.setDemand(
          subscription,
          plan,
          new Set(established),
        )
        establishedReady = original.changed && original.ready === true
      } catch (error) {
        initialFailure =
          error instanceof Error
            ? { name: error.name, message: error.message }
            : { name: typeof error, message: String(error) }
      }
      observe('established admission', {
        ready: establishedReady,
        failure: initialFailure,
      })
      if (!establishedReady) return
      let outcome: string
      let failure: { name: string; message: string } | null = null
      try {
        if (environment === 'without process')
          vi.stubGlobal('process', undefined)
        else vi.stubEnv('NODE_ENV', environment)
        const updated = controller.setDemand(
          subscription,
          plan,
          new Set(replacement),
        )
        outcome = updated.changed && updated.ready === true ? 'ready' : 'other'
      } catch (error) {
        outcome = error instanceof Error ? 'error' : 'non-Error'
        failure =
          error instanceof Error
            ? { name: error.name, message: error.message }
            : { name: typeof error, message: String(error) }
      } finally {
        vi.unstubAllGlobals()
        vi.unstubAllEnvs()
      }
      observe('replacement admission', {
        acquisitions: acquisitions.map(({ keys }) => keys),
        outcome,
        failure,
        linked,
        establishedActive: acquisitions[0]?.signal?.aborted === false,
        released,
      })
    } finally {
      controller.clear()
    }
  },
  check({ state, environment, requiredStates }, trace, expected) {
    const initial = trace.find(
      (event) => event.checkpoint === 'established admission',
    )?.value
    if (JSON.stringify(initial) !== JSON.stringify(expected.initial))
      return violation(
        'established admission',
        'The accepted initial snapshot did not establish usable coverage.',
        snapshotAdmissionLaw,
        { actual: initial, expected: expected.initial },
      )
    const checkpoint = 'replacement admission'
    const actual = trace.find((event) => event.checkpoint === checkpoint)?.value
    return JSON.stringify(actual) === JSON.stringify(expected.replacement) &&
      trace.some(
        (event) => event.checkpoint === 'reach' && event.value === state,
      ) &&
      trace.some(
        (event) =>
          event.checkpoint === 'reach' &&
          event.value ===
            snapshotAdmissionEnvironmentState({ state, environment }),
      ) &&
      requiredStates.every((required) =>
        trace.some(
          ({ checkpoint: cut, value }) => cut === 'reach' && value === required,
        ),
      )
      ? pass
      : violation(
          checkpoint,
          'The replacement changed its invariant diagnostic, readiness or the established acquisition incorrectly.',
          snapshotAdmissionLaw,
          { actual, expected: expected.replacement },
        )
  },
  calibrations: [
    ...snapshotAdmissionConstructions.map(({ name }) => ({
      name: `${name}: rejects missing construction reach`,
      law: snapshotAdmissionLaw,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== 'reach'),
    })),
    ...snapshotAdmissionCells.flatMap((cell) => [
      {
        name: `${snapshotAdmissionEnvironmentState(cell)}: rejects missing environment reach`,
        law: snapshotAdmissionLaw,
        history: { constructed: snapshotAdmissionEnvironmentState(cell) },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter(
            ({ checkpoint, value }) =>
              checkpoint !== 'reach' ||
              value !== snapshotAdmissionEnvironmentState(cell),
          ),
      },
      ...(cell.state === 'accepted snapshot'
        ? []
        : [
            {
              name: `${snapshotAdmissionEnvironmentState(cell)}: rejects wrong invariant diagnostic`,
              law: snapshotAdmissionLaw,
              history: { constructed: snapshotAdmissionEnvironmentState(cell) },
              corrupt: (trace: ReadonlyArray<Observation>) =>
                trace.map((event) =>
                  event.checkpoint === 'replacement admission'
                    ? {
                        ...event,
                        value: {
                          ...(event.value as Record<string, unknown>),
                          failure: {
                            name: 'Error',
                            message: 'wrong invariant diagnostic',
                          },
                        },
                      }
                    : event,
                ),
            },
          ]),
    ]),
  ],
})

/**
 * A held replacement covers all requested keys. Failure of older overlapping
 * work cannot cancel that replacement when the same keys are requested again.
 */
const retainedReplacementState = 'older overlapping coverage failed'
const failedReplacementState = 'replacement failed after older coverage applied'
const replacementStates = [
  retainedReplacementState,
  failedReplacementState,
] as const
const retainedReplacementLaw =
  'Repeating a demand retains a live replacement or retries a failed replacement over the same full key set.'

oracleProperty({
  id: 'includes-temporal.retained-replacement',
  law: {
    statement: retainedReplacementLaw,
    authority:
      'Live-query ARCHITECTURE.md, Demand grouping and ownership, and laws 6, 7, and 10.',
    limits:
      'One direct demand controller and subscription. A sliding key set starts a replacement over two to four keys.',
  },
  owns: [
    'src/query/live/subset-demand-controller.ts#SubsetDemandController.setDemand',
  ],
  histories: {
    arbitrary: fc.record({
      first: fc.integer({ min: 1, max: 50 }),
      size: fc.integer({ min: 2, max: 4 }),
      state: fc.constantFrom(...replacementStates),
    }),
    runs: 8,
    fixedSeeds: [2326],
    states: replacementStates,
    constructed: replacementStates.map((state) => ({
      name: state,
      enters: [state],
      build: (history: { first: number; size: number }) => ({
        ...history,
        state,
      }),
    })),
  },
  resolve: (history) => history,
  model({ first, size, state }) {
    const keys = (start: number) =>
      Array.from({ length: size }, (_, offset) => start + offset)
    const retry = state === failedReplacementState
    const requests = [
      { keys: keys(first), refetch: false },
      { keys: keys(first + 1), refetch: false },
    ]
    if (retry) requests.push({ keys: keys(first + 1), refetch: true })
    return {
      held: {
        requests,
        replacementActive: true,
        outcome: 'pending',
        establishedCoverageHeld: retry,
        requestErrors: retry ? size : 0,
      },
      settled: {
        outcome: 'fulfilled',
        applied: retry ? [first, ...keys(first + 1)] : keys(first + 1),
        previousLeaseReleased: true,
        requestErrors: 0,
      },
    }
  },
  async driver({ first, size, state }, observe) {
    const retry = state === failedReplacementState
    const oldKeys = Array.from({ length: size }, (_, offset) => first + offset)
    const newKeys = oldKeys.map((key) => key + 1)
    const fault = new Error('the selected acquisition failed')
    const requests: Array<{
      keys: Array<number>
      signal?: AbortSignal
      response: Deferred<void>
      refetch: boolean
    }> = []
    const comments = createCollection<Comment, number>({
      getKey: (row) => row.id,
      syncMode: 'on-demand',
      autoIndex: 'eager',
      defaultIndexType: BasicIndex,
      sync: {
        sync(operations) {
          operations.markReady()
          return {
            async loadSubset(options) {
              const response = createDeferred<void>()
              const keys = correlationKeys([options], 'postId')
              requests.push({
                keys,
                signal: options.signal,
                response,
                refetch: options.refetch === true,
              })
              await response.promise
              if (options.signal?.aborted) return
              operations.begin()
              for (const postId of keys)
                operations.write({
                  type: comments.has(postId) ? 'update' : 'insert',
                  value: { id: postId, postId, body: '' },
                })
              await operations.commit()
            },
          }
        },
      },
    })
    const subscription = comments.subscribeChanges(() => {}, {
      includeInitialState: false,
    })
    const errors = new Map<string, Error>()
    const controller = new SubsetDemandController((_plan, key, error) => {
      if (error) errors.set(key, error)
      else errors.delete(key)
    })
    const plan: LazyDemandPlan = {
      id: 'retained-replacement',
      path: ['postId'],
      collectionId: comments.id,
      initialKeys: new Set(),
      SubsetDemandController,
    }
    const setDemand = (keys: Array<number>) => {
      const receipt = { outcome: 'pending' }
      const settled = Promise.resolve(
        controller.setDemand(subscription, plan, new Set(keys)).ready,
      ).then(
        () => (receipt.outcome = 'fulfilled'),
        (error: unknown) =>
          (receipt.outcome = error === fault ? 'own-error' : 'other-error'),
      )
      return { receipt, settled }
    }
    try {
      const oldOutcome = setDemand(oldKeys)
      const old = requests[0]
      if (retry) {
        old?.response.resolve()
        await flushPromises()
      }
      const replacement = setDemand(newKeys)
      const firstReplacement = requests[1]
      const failed = retry ? firstReplacement : old
      const failedOutcome = retry ? replacement : oldOutcome
      failed?.response.reject(fault)
      const observedFailure = await Promise.race([
        failedOutcome.settled,
        flushPromises().then(() => 'pending'),
      ])
      if (
        observedFailure === 'own-error' &&
        (retry
          ? oldOutcome.receipt.outcome === 'fulfilled' &&
            old?.signal?.aborted === false
          : firstReplacement?.signal?.aborted === false &&
            firstReplacement.response.isPending())
      )
        observe('reach', state)
      const repeated = setDemand([...newKeys].reverse())
      const active = retry ? repeated : replacement
      const held = retry ? requests[2] : firstReplacement
      await flushPromises()
      observe('held', {
        requests: requests.map(({ keys, refetch }) => ({ keys, refetch })),
        replacementActive: held?.signal?.aborted === false,
        outcome: active.receipt.outcome,
        establishedCoverageHeld:
          retry &&
          old?.signal?.aborted === false &&
          oldKeys.every((key) => comments.has(key)),
        requestErrors: [...errors.values()].every((error) => error === fault)
          ? errors.size
          : 'wrong-error',
      })
      held?.response.resolve()
      await flushPromises()
      observe('settled', {
        outcome: active.receipt.outcome,
        applied: [...comments.base.keys()].sort((a, b) => a - b),
        previousLeaseReleased: old?.signal?.aborted === true,
        requestErrors: errors.size,
      })
    } finally {
      controller.clear()
      subscription.unsubscribe()
      for (const request of requests) request.response.resolve()
      await comments.cleanup()
    }
  },
  check({ state }, trace, expected) {
    if (
      !trace.some(
        ({ checkpoint, value }) => checkpoint === 'reach' && value === state,
      )
    )
      return violation(
        'rejected receipt',
        'The selected acquisition did not fail with the expected overlapping coverage.',
        retainedReplacementLaw,
      )
    for (const checkpoint of ['held', 'settled'] as const) {
      const actual = trace.find(
        (event) => event.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(expected[checkpoint]))
        return violation(
          checkpoint,
          'The held replacement lost its authority.',
          retainedReplacementLaw,
          { actual, expected: expected[checkpoint] },
        )
    }
    return pass
  },
  calibrations: replacementStates.map((state) => ({
    name: `rejects missing ${state}`,
    law: retainedReplacementLaw,
    history: { constructed: state },
    corrupt: (trace) =>
      trace.filter(({ checkpoint }) => checkpoint !== 'reach'),
  })),
})

/**
 * Clearing the failed key can synchronously admit a newer demand. From that
 * callback onward only the newer demand can decide which work stays pending.
 */
const clearReentryStates = [
  'retire to empty',
  'replace while clearing',
  'retain another failed key',
  'clear the controller while retiring failed keys',
] as const
const clearReentryLaw =
  'Retired-key callbacks leave the latest demand authoritative and release each retired acquisition even if a callback clears the controller.'

oracleProperty({
  id: 'includes-temporal.retired-key-reentry',
  law: {
    statement: clearReentryLaw,
    authority:
      'Live-query ARCHITECTURE.md, Demand grouping and ownership, and laws 6, 9, and 16.',
    limits:
      'One controlled on-demand source. A retired-key callback admits a new held demand or clears the controller while another failed key still retires.',
  },
  owns: [
    'src/query/live/subset-demand-controller.ts#SubsetDemandController.setDemand',
  ],
  histories: {
    arbitrary: fc.record({
      id: fc.integer({ min: 1, max: 50 }),
      state: fc.constantFrom(...clearReentryStates),
    }),
    runs: 8,
    fixedSeeds: [2326],
    states: clearReentryStates,
    constructed: clearReentryStates.map((state) => ({
      name: state,
      enters: [state],
      build: ({ id }: { id: number }) => ({ id, state }),
    })),
  },
  resolve: (history) => history,
  model({ id, state }) {
    const retainsKey = state === 'retain another failed key'
    const clears = state === 'clear the controller while retiring failed keys'
    const prior = retainsKey || clears ? [id, id + 1] : [id]
    const current = clears ? [] : retainsKey ? [id + 1, id + 2] : [id + 2]
    const acquired = clears ? [prior] : [prior, current]
    return {
      returned: {
        pending: !clears,
        olderChangeAccepted: false,
        returnFailure: null,
        acquired,
        oldAborted: true,
        currentAborted: clears ? null : false,
        requestErrors: retainsKey ? 1 : 0,
      },
      repeated: { acquired, pending: !clears },
      applied: {
        pending: false,
        outcome: clears ? 'absent' : 'fulfilled',
        rows: current,
        keyReported: true,
        requestErrors: 0,
      },
    }
  },
  async driver({ id, state }, observe) {
    const retainsKey = state === 'retain another failed key'
    const clears = state === 'clear the controller while retiring failed keys'
    const oldKeys = retainsKey || clears ? [id, id + 1] : [id]
    const currentKeys = clears ? [] : retainsKey ? [id + 1, id + 2] : [id + 2]
    const original = createDeferred<void>()
    const replacement = createDeferred<void>()
    const failure = new Error('retired key failed')
    const requests: Array<{ keys: Array<number>; signal?: AbortSignal }> = []
    const source = controlledIncludeProvider(db)(async (options) => {
      const keys = correlationKeys([options], 'parentId')
      requests.push({ keys, signal: options.signal })
      await (requests.length === 1 ? original.promise : replacement.promise)
      return keys.map((key) => ({ id: key, parentId: key, value: key }))
    })
    const subscription = source.collection.subscribeChanges(() => {}, {
      includeInitialState: false,
    })
    const plan: LazyDemandPlan = {
      id: 'retired-key-reentry',
      path: ['parentId'],
      collectionId: source.collection.id,
      initialKeys: new Set(),
      SubsetDemandController,
    }
    const receipt = { outcome: 'absent' }
    const callback = { enabled: false, entered: false, reported: false }
    const errors = new Map<string, Error>()
    let failedKey: string | undefined
    const controller = new SubsetDemandController((_plan, key, error) => {
      if (error) {
        if (error === failure) failedKey ??= key
        errors.set(key, error)
        return
      }
      errors.delete(key)
      if (callback.entered && key !== failedKey) callback.reported = true
      if (!callback.enabled || key !== failedKey) return
      callback.enabled = false
      callback.entered = true
      if (clears) {
        controller.clear()
        return
      }
      const current = setDemand(currentKeys)
      receipt.outcome = 'pending'
      void Promise.resolve(current.ready).then(
        () => (receipt.outcome = 'fulfilled'),
        () => (receipt.outcome = 'rejected'),
      )
    })
    const setDemand = (keys: Array<number>) =>
      controller.setDemand(subscription, plan, new Set(keys))
    const acquired = () => requests.map(({ keys }) => keys)
    try {
      const initial = setDemand(oldKeys)
      const rejected = Promise.resolve(initial.ready).then(
        () => 'fulfilled',
        (error: unknown) => (error === failure ? 'own-error' : 'other-error'),
      )
      original.reject(failure)
      const outcome = await Promise.race([
        rejected,
        flushPromises().then(() => 'pending'),
      ])
      const failedKeys = errors.size
      callback.enabled = true
      let outer: DemandUpdate | undefined
      let returnFailure: 'error' | 'non-Error' | null = null
      try {
        outer = setDemand(state === 'replace while clearing' ? [id + 1] : [])
      } catch (error) {
        returnFailure = error instanceof Error ? 'error' : 'non-Error'
      }
      void Promise.resolve(outer?.ready).catch(() => undefined)
      const [old, current] = requests
      if (
        outcome === 'own-error' &&
        failedKeys === oldKeys.length &&
        callback.entered &&
        (clears
          ? requests.length === 1
          : current?.keys.join() === currentKeys.join())
      )
        observe('reach', state)
      observe('returned', {
        pending: controller.hasPendingDemand(plan.id),
        olderChangeAccepted: outer?.changed ?? null,
        returnFailure,
        acquired: acquired(),
        oldAborted: old?.signal?.aborted,
        currentAborted: current?.signal?.aborted ?? null,
        requestErrors: [...errors.values()].every((error) => error === failure)
          ? errors.size
          : 'wrong-error',
      })
      void Promise.resolve(setDemand(currentKeys).ready).catch(() => undefined)
      observe('repeated', {
        acquired: acquired(),
        pending: controller.hasPendingDemand(plan.id),
      })
      replacement.resolve()
      await flushPromises()
      observe('applied', {
        pending: controller.hasPendingDemand(plan.id),
        outcome: receipt.outcome,
        rows: source.collection.toArray
          .map(({ id: key }) => key)
          .sort((a, b) => a - b),
        keyReported: callback.reported,
        requestErrors: errors.size,
      })
    } finally {
      controller.clear()
      subscription.unsubscribe()
      original.resolve()
      replacement.resolve()
      await source.cleanup()
    }
  },
  check({ state }, trace, expected) {
    if (
      !trace.some(
        ({ checkpoint, value }) => checkpoint === 'reach' && value === state,
      )
    )
      return violation(
        'error removal callback',
        'The callback did not exercise the declared demand change.',
        clearReentryLaw,
      )
    for (const checkpoint of ['returned', 'repeated', 'applied'] as const) {
      const actual = trace.find(
        (event) => event.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(expected[checkpoint]))
        return violation(
          checkpoint,
          'The demand change gave an obsolete decision or left retired work active.',
          clearReentryLaw,
          { actual, expected: expected[checkpoint] },
        )
    }
    return pass
  },
  calibrations: clearReentryStates.map((state) => ({
    name: `rejects missing ${state}`,
    law: clearReentryLaw,
    history: { constructed: state },
    corrupt: (trace) =>
      trace.filter(({ checkpoint }) => checkpoint !== 'reach'),
  })),
})

// A release can synchronously admit demand through the adapter's abort or
// unload callback. The retiring call must leave that later admission in
// charge of the plan. Its caller consumes the empty result as an instruction
// to retire the live query's readiness participant.
const releaseCallbackStates = [
  'abort admits newer demand',
  'unload admits newer demand',
  'unload supersedes a nonempty replacement',
  'release leaves demand empty',
] as const
type ReleaseCallbackHistory = {
  state: (typeof releaseCallbackStates)[number]
  first: number
  count: number
}
const releaseCallbackLaw =
  'A demand change reports an accepted result only while it still owns the plan after releasing its old acquisitions.'

oracleProperty({
  id: 'includes-temporal.release-callback-demand',
  law: {
    statement: releaseCallbackLaw,
    authority:
      'Live-query ARCHITECTURE.md, Replay participants and failure, and laws 6, 9, and 10.',
    limits:
      'One real on-demand subscription and demand controller. While older acquisitions remain held, a provider abort or unload callback can admit newer keys during an empty or nonempty demand change.',
  },
  owns: [
    'src/query/live/subset-demand-controller.ts#SubsetDemandController.setDemand',
  ],
  histories: {
    arbitrary: fc.record({
      state: fc.constantFrom(...releaseCallbackStates),
      first: fc.integer({ min: 1, max: 50 }),
      count: fc.integer({ min: 1, max: 4 }),
    }),
    runs: 8,
    fixedSeeds: [2326],
    states: releaseCallbackStates,
    constructed: releaseCallbackStates.map((state) => ({
      name: state,
      enters: [state],
      build: (history: ReleaseCallbackHistory) => ({ ...history, state }),
    })),
  },
  resolve: (history) => history,
  model({ state, first, count }) {
    const original = Array.from({ length: count }, (_, index) => first + index)
    const supersedes = state === 'unload supersedes a nonempty replacement'
    const intermediate = original.map((key) => key + count)
    const current = supersedes
      ? intermediate.map((key) => key + count)
      : intermediate
    const reenters = state !== 'release leaves demand empty'
    return {
      returned: {
        retirement: reenters
          ? { changed: false }
          : { changed: true, empty: true },
        pending: reenters,
        receipt: reenters ? 'pending' : null,
        requests: [
          { keys: original, aborted: true },
          ...(supersedes ? [{ keys: intermediate, aborted: true }] : []),
          ...(reenters ? [{ keys: current, aborted: false }] : []),
        ],
        unloads: supersedes ? [original, intermediate] : [original],
      },
      settled: {
        pending: false,
        receipt: reenters ? 'fulfilled' : null,
        delivered: reenters ? current : [],
      },
    }
  },
  async driver({ state, first, count }, observe) {
    const originalKeys = Array.from(
      { length: count },
      (_, index) => first + index,
    )
    const supersedes = state === 'unload supersedes a nonempty replacement'
    const intermediateKeys = originalKeys.map((key) => key + count)
    const currentKeys = supersedes
      ? intermediateKeys.map((key) => key + count)
      : intermediateKeys
    const original = createDeferred<void>()
    const intermediate = createDeferred<void>()
    const successor = createDeferred<void>()
    const requests: Array<{ keys: Array<number>; signal?: AbortSignal }> = []
    const unloads: Array<Array<number>> = []
    const delivered = new Set<number>()
    let receipt: string | null = null
    let retiring = false
    const reentry = { entered: false }
    const comments = createCollection<Comment, number>({
      getKey: (row) => row.id,
      syncMode: 'on-demand',
      autoIndex: 'eager',
      defaultIndexType: BasicIndex,
      sync: {
        sync({ begin, write, commit, markReady }) {
          markReady()
          return {
            async loadSubset(options) {
              const keys = correlationKeys([options], 'postId')
              const firstRequest = requests.length === 0
              requests.push({ keys, signal: options.signal })
              if (firstRequest && state === 'abort admits newer demand')
                options.signal?.addEventListener('abort', admitCurrent, {
                  once: true,
                })
              const response = firstRequest
                ? original
                : supersedes && requests.length === 2
                  ? intermediate
                  : successor
              await response.promise
              if (options.signal?.aborted) return
              begin()
              for (const postId of keys)
                write({
                  type: 'insert',
                  value: { id: postId, postId, body: '' },
                })
              await commit()
            },
            unloadSubset(options) {
              unloads.push(correlationKeys([options], 'postId'))
              if (state === 'unload admits newer demand' || supersedes)
                admitCurrent()
            },
          }
        },
      },
    })
    comments.createIndex((row) => row.postId)
    const subscription = comments.subscribeChanges(
      (changes) => {
        for (const change of changes) {
          if (change.type === 'delete') delivered.delete(change.key)
          else delivered.add(change.key)
        }
      },
      { includeInitialState: false },
    )
    const controller = new SubsetDemandController()
    const plan: LazyDemandPlan = {
      id: 'release-callback-demand',
      path: ['postId'],
      collectionId: comments.id,
      initialKeys: new Set(),
      SubsetDemandController,
    }
    function admitCurrent() {
      if (!retiring || reentry.entered) return
      reentry.entered = true
      const current = controller.setDemand(
        subscription,
        plan,
        new Set(currentKeys),
      )
      receipt = 'pending'
      void Promise.resolve(current.ready).then(
        () => (receipt = 'fulfilled'),
        () => (receipt = 'rejected'),
      )
    }
    const pending = () => controller.hasPendingDemand(plan.id)
    const disposition = (update: DemandUpdate | undefined) => ({
      changed: update?.changed,
      empty: update?.empty,
      ready: update?.ready instanceof Promise ? 'promise' : update?.ready,
    })
    try {
      const initial = controller.setDemand(
        subscription,
        plan,
        new Set(originalKeys),
      )
      void Promise.resolve(initial.ready).catch(() => undefined)
      const originalPending = pending()
      retiring = true
      const retirement = controller.setDemand(
        subscription,
        plan,
        new Set(supersedes ? intermediateKeys : []),
      )
      retiring = false
      const old = requests[0]
      const current = requests.at(-1)
      const replaced = requests[1]
      const observedReplacement =
        !supersedes ||
        (replaced?.keys.join() === intermediateKeys.join() &&
          replaced.signal?.aborted === true &&
          intermediate.isPending())
      if (
        originalPending &&
        original.isPending() &&
        old?.keys.join() === originalKeys.join() &&
        old.signal?.aborted === true &&
        unloads.length === (supersedes ? 2 : 1) &&
        observedReplacement &&
        (state === 'release leaves demand empty'
          ? !reentry.entered && requests.length === 1
          : reentry.entered &&
            current?.keys.join() === currentKeys.join() &&
            current.signal?.aborted === false &&
            successor.isPending())
      ) {
        observe('reach', state)
      }
      observe('returned', {
        retirement: disposition(retirement),
        pending: pending(),
        receipt,
        requests: requests.map(({ keys, signal }) => ({
          keys,
          aborted: signal?.aborted,
        })),
        unloads: [...unloads],
      })
      successor.resolve()
      await flushPromises()
      observe('settled', {
        pending: pending(),
        receipt,
        delivered: [...delivered].sort((left, right) => left - right),
      })
    } finally {
      retiring = false
      controller.clear()
      subscription.unsubscribe()
      original.resolve()
      intermediate.resolve()
      successor.resolve()
      await comments.cleanup()
    }
  },
  check({ state }, trace, expected) {
    if (
      !trace.some(
        ({ checkpoint, value }) => checkpoint === 'reach' && value === state,
      )
    )
      return violation(
        'release callback',
        'The retirement did not exercise the declared release boundary.',
        releaseCallbackLaw,
      )
    for (const checkpoint of ['returned', 'settled'] as const) {
      const actual = trace.find(
        (event) => event.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(expected[checkpoint]))
        return violation(
          checkpoint,
          'The release returned a disposition inconsistent with current demand.',
          releaseCallbackLaw,
          { actual, expected: expected[checkpoint] },
        )
    }
    return pass
  },
})

// Truncate cancels the physical request while the same keyed demand stays
// active. Deliver the retired transport with its replacement still held.
// Only the replacement's verdict can release the waiting consumer. A later
// keyed request can fail while the replacement still holds its earlier keys.
const heldReplayStates = [
  'obsolete-response-while-replay-held',
  'new-failure-while-replay-held',
] as const

oracleProperty({
  id: 'includes-temporal.keyed-replay-settlement',
  law: {
    statement:
      'A canceled acquisition cannot settle its surviving demand while the replacement replay is held. A new request failure belongs to the replay verdict.',
    authority:
      'Live-query ARCHITECTURE.md, Source cancellation and applied settlement, Replay participants and failure, and laws 6, 7, and 10.',
    limits:
      'One keyed demand, one truncate replay, a real core subscription, and a controlled source. A disjoint new key can reject before the original keys finish replaying.',
  },
  owns: ['src/query/live/subset-demand-controller.ts#startSegment'],
  histories: {
    arbitrary: fc.record({
      state: fc.constantFrom(...heldReplayStates),
      first: fc.integer({ min: 1, max: 20 }),
      count: fc.integer({ min: 1, max: 4 }),
      rejects: fc.boolean(),
    }),
    runs: 8,
    fixedSeeds: [2326],
    states: heldReplayStates,
    constructed: heldReplayStates.map((state) => ({
      name: state,
      enters: [state],
      build: (sample: { first: number; count: number; rejects: boolean }) => ({
        ...sample,
        state,
      }),
    })),
  },
  resolve: (history) => history,
  model: ({ state, first, count }) => ({
    held: {
      outcome: 'pending',
      replay: 'pending',
      grownDemand: state === 'new-failure-while-replay-held' ? 'pending' : null,
      keyErrors: [],
      pendingDemand: true,
      applied: [],
    },
    settled: {
      outcome: 'fulfilled',
      replay:
        state === 'new-failure-while-replay-held' ? 'own-error' : 'fulfilled',
      grownDemand:
        state === 'new-failure-while-replay-held' ? 'fulfilled' : null,
      keyErrors: [],
      pendingDemand: false,
      applied: Array.from({ length: count }, (_, index) => first + index),
    },
  }),
  async driver({ state, first, count, rejects }, observe) {
    const keys = Array.from({ length: count }, (_, index) => first + index)
    const retired = createDeferred<void>()
    const replacement = createDeferred<void>()
    const added = createDeferred<void>()
    void retired.promise.catch(() => undefined)
    void added.promise.catch(() => undefined)
    const gates = [retired, replacement, added]
    const failure = new Error('new keyed acquisition failed during replay')
    const requests: Array<{ keys: Array<number>; signal?: AbortSignal }> = []
    let truncate!: () => true | Promise<void>
    const comments = createCollection<Comment, number>({
      getKey: (row) => row.id,
      syncMode: 'on-demand',
      autoIndex: 'eager',
      defaultIndexType: BasicIndex,
      sync: {
        sync(ops) {
          ops.markReady()
          truncate = () => {
            ops.begin()
            ops.truncate()
            return ops.commit()
          }
          return {
            async loadSubset(options) {
              const requested = correlationKeys([options], 'postId')
              requests.push({ keys: requested, signal: options.signal })
              await gates[requests.length - 1]!.promise
              if (options.signal?.aborted) return
              ops.begin()
              for (const postId of requested)
                ops.write({
                  type: 'insert',
                  value: { id: postId, postId, body: '' },
                })
              await ops.commit()
            },
          }
        },
      },
    })
    const keyErrors: Array<string> = []
    const controller = new SubsetDemandController((_plan, _key, error) => {
      if (error) keyErrors.push(error === failure ? 'own-error' : 'other-error')
    })
    const subscription = comments.subscribeChanges(() => {}, {
      includeInitialState: false,
    })
    const plan: LazyDemandPlan = {
      id: 'keyed-replay',
      path: ['postId'],
      collectionId: comments.id,
      initialKeys: new Set(),
      SubsetDemandController,
    }
    let outcome = 'pending'
    let replay = 'pending'
    let grownDemand: string | null = null
    const snapshot = () => ({
      outcome,
      replay,
      grownDemand,
      keyErrors: [...keyErrors],
      pendingDemand: controller.hasPendingDemand(plan.id),
      applied: [...comments.base.keys()].sort((a, b) => a - b),
    })
    try {
      const update = controller.setDemand(subscription, plan, new Set(keys))
      void Promise.resolve(update.ready).then(
        () => (outcome = 'fulfilled'),
        () => (outcome = 'rejected'),
      )
      await truncate()
      await flushPromises()
      const completion = subscription.pendingTruncateReplacement
      void completion?.then(
        () => (replay = 'fulfilled'),
        (error: unknown) =>
          (replay = error === failure ? 'own-error' : 'other-error'),
      )
      const [oldRequest, currentRequest] = requests
      const replayHeld =
        completion !== undefined &&
        requests.length === 2 &&
        oldRequest?.signal?.aborted &&
        currentRequest?.signal?.aborted === false &&
        [oldRequest, currentRequest].every((request) =>
          keys.every((key) => request.keys.includes(key)),
        )
      if (state === 'new-failure-while-replay-held') {
        const newKey = first + count
        grownDemand = 'pending'
        const next = controller.setDemand(
          subscription,
          plan,
          new Set([...keys, newKey]),
        )
        void Promise.resolve(next.ready).then(
          () => (grownDemand = 'fulfilled'),
          (error: unknown) =>
            (grownDemand = error === failure ? 'own-error' : 'other-error'),
        )
        const addedRequest = requests[2]
        if (
          replayHeld &&
          addedRequest?.signal?.aborted === false &&
          addedRequest.keys.join() === String(newKey)
        )
          observe('reach', state)
        added.reject(failure)
      } else if (replayHeld) {
        observe('reach', state)
      }
      if (rejects) retired.reject(new Error('retired acquisition rejected'))
      else retired.resolve()
      await flushPromises()
      observe('held', snapshot())
      replacement.resolve()
      await flushPromises()
      observe('settled', snapshot())
    } finally {
      retired.resolve()
      replacement.resolve()
      added.resolve()
      controller.clear()
      subscription.unsubscribe()
      await comments.cleanup()
    }
  },
  check({ state }, trace, expected) {
    const law = 'surviving demand waits for applied replay coverage'
    for (const checkpoint of ['held', 'settled'] as const) {
      const actual = trace.find(
        (event) => event.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(expected[checkpoint]))
        return violation(checkpoint, 'keyed demand receipt differs', law, {
          actual,
          expected: expected[checkpoint],
        })
    }
    return trace.some(
      (event) => event.checkpoint === 'reach' && event.value === state,
    )
      ? pass
      : violation('replay start', 'the replacement acquisition was absent', law)
  },
})

// Replay replaces the health verdict for a demand. Only an applied success
// can also turn its previous failed acquisition into established coverage.
const replayCoverageStates = [
  'replay applies',
  'replay rejects',
  'replay applies and admits a new plan',
] as const
const replayCoverageLaw =
  'A replay verdict replaces earlier key errors, and only an applied successful replay supplies missing key coverage.'

oracleProperty({
  id: 'includes-temporal.replay-coverage',
  law: {
    statement: replayCoverageLaw,
    authority:
      'Live-query ARCHITECTURE.md, Replay participants and failure, and laws 7, 10, and 16.',
    limits:
      'One real on-demand subscription and an original plan whose request fails. Replay applies every key or rejects. Repeating the same keys observes the retained coverage. Clearing a replayed error can admit a new plan during the verdict callback.',
  },
  owns: [
    'src/query/live/subset-demand-controller.ts#SubsetDemandController.clearRequestErrors',
    'src/query/live/subset-demand-controller.ts#SubsetDemandController.setDemand',
  ],
  histories: {
    arbitrary: fc.record({
      state: fc.constantFrom(...replayCoverageStates),
      first: fc.integer({ min: 1, max: 30 }),
      count: fc.integer({ min: 1, max: 3 }),
    }),
    runs: 8,
    fixedSeeds: [2326],
    states: replayCoverageStates,
    constructed: replayCoverageStates.map((state) => ({
      name: state,
      enters: [state],
      build: (history: { first: number; count: number }) => ({
        ...history,
        state,
      }),
    })),
  },
  resolve: ({ first, count, state }) => ({
    state,
    keys: Array.from({ length: count }, (_, index) => first + index),
  }),
  model({ state, keys }) {
    const covered = state !== 'replay rejects'
    const later = state === 'replay applies and admits a new plan'
    return {
      verdict: covered ? 'replay applies' : 'replay rejects',
      errorsRemaining: 0,
      retryPending: !covered,
      retryChanged: !covered,
      laterPending: later,
      appliedKeys: covered ? keys : [],
      acquisitions: [
        keys,
        keys,
        ...(later ? [[keys.at(-1)! + 1]] : covered ? [] : [keys]),
      ],
    }
  },
  async driver({ state, keys }, observe) {
    const firstFailure = new Error('original acquisition failed')
    const replayFailure = new Error('replay acquisition failed')
    const responses = [0, 1, 2].map(() =>
      createDeferred<Array<{ id: number; parentId: number; value: number }>>(),
    )
    const acquisitions: Array<Array<number>> = []
    const provider = controlledIncludeProvider(db)((options) => {
      acquisitions.push(correlationKeys([options], 'parentId'))
      return responses[acquisitions.length - 1]!.promise
    })
    const errors = new Map<string, Error>()
    const health: { onCleared?: () => void } = {}
    const controller = new SubsetDemandController((_plan, key, error) => {
      if (error) errors.set(key, error)
      else if (errors.delete(key)) health.onCleared?.()
    })
    let verdict: string | undefined
    const subscription = provider.collection.subscribeChanges(() => {}, {
      includeInitialState: false,
      truncateReplayPublication: {
        start() {},
        succeed() {
          verdict = 'replay applies'
          controller.clearRequestErrors(true)
        },
        fail(failures) {
          verdict =
            failures[0] === replayFailure ? 'replay rejects' : 'wrong failure'
          controller.clearRequestErrors(false)
        },
        siblingReplays: () => undefined,
      },
    })
    const plan: LazyDemandPlan = {
      id: 'replay-coverage',
      path: ['parentId'],
      collectionId: provider.collection.id,
      initialKeys: new Set(),
      SubsetDemandController,
    }
    const laterPlan = { ...plan, id: 'after-replay-coverage' }
    const laterKey = keys.at(-1)! + 1
    const admitsLater = state === 'replay applies and admits a new plan'
    const expectedVerdict =
      state === 'replay rejects' ? 'replay rejects' : 'replay applies'
    const setDemand = () =>
      controller.setDemand(subscription, plan, new Set(keys))
    try {
      const original = setDemand()
      const originalFailed = Promise.resolve(original.ready).then(
        () => false,
        (error: unknown) => error === firstFailure,
      )
      responses[0]!.reject(firstFailure)
      const sawOriginalErrors =
        (await originalFailed) && errors.size === keys.length
      await provider.truncate?.()
      await flushPromises()
      if (admitsLater) {
        health.onCleared = () => {
          health.onCleared = undefined
          const later = controller.setDemand(
            subscription,
            laterPlan,
            new Set([laterKey]),
          )
          void Promise.resolve(later.ready).catch(() => undefined)
        }
      }
      if (state !== 'replay rejects') {
        responses[1]!.resolve(
          keys.map((key) => ({ id: key, parentId: key, value: key })),
        )
      } else {
        responses[1]!.reject(replayFailure)
      }
      await flushPromises()
      const reachedAtVerdict = admitsLater
        ? acquisitions.length === 3 &&
          acquisitions[2]?.join() === String(laterKey) &&
          responses[2]!.isPending()
        : acquisitions.length === 2
      if (sawOriginalErrors && reachedAtVerdict && verdict === expectedVerdict)
        observe('reach', state)
      const retry = setDemand()
      void Promise.resolve(retry.ready).catch(() => undefined)
      observe('repeated demand', {
        verdict,
        errorsRemaining: errors.size,
        retryPending: controller.hasPendingDemand(plan.id),
        retryChanged: retry.changed,
        laterPending: controller.hasPendingDemand(laterPlan.id),
        appliedKeys: Array.from(
          provider.collection.base.values(),
          (row) => row.id,
        ).sort((a, b) => a - b),
        acquisitions,
      })
    } finally {
      controller.clear()
      subscription.unsubscribe()
      for (const response of responses) response.resolve([])
      await provider.cleanup()
    }
  },
  check({ state }, trace, expected) {
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === 'repeated demand',
    )?.value
    return trace.some(
      ({ checkpoint, value }) => checkpoint === 'reach' && value === state,
    ) && JSON.stringify(actual) === JSON.stringify(expected)
      ? pass
      : violation(
          'repeated demand',
          'Coverage or key errors disagreed with the replay verdict.',
          replayCoverageLaw,
          { expected, actual },
        )
  },
})

/**
 * # Which child acquisitions control initial-query readiness and publication?
 *
 * Parent routes can appear, disappear, and return. Their correlated child
 * demand changes with them. A settled Promise does not identify current work.
 * The model follows logical demand incarnations and applies these laws:
 *
 * 1. Successful current acquisitions must cover every reachable child demand
 *    before initial-query readiness, with their establishing sync writes applied.
 * 2. Demand that is no longer reachable cannot block initial-query readiness.
 * 3. An obsolete acquisition cannot publish request-scoped rows, satisfy
 *    current demand, or complete the current preload.
 * 4. A subset-load promise fulfills only after its establishing sync writes apply.
 * 5. Failure belongs to the demand that failed. Retired failure cannot poison
 *    a later demand or keep unrelated graph work private.
 * 6. Growth loads only uncovered keys. Churn replaces fragmented coverage only
 *    after the complete current union applies; failure preserves prior coverage.
 * 7. Source Collection readiness gates initial-query readiness only for an
 *    eager source. An on-demand source, including one
 *    whose Collection readiness lags its settled subsets, gates it through
 *    demand alone. An Effect with `skipInitial` ends suppression at the same
 *    point.
 *
 * No one state machine mirrors the production controller. The declared models
 * cover initial-query readiness (Model A), the current demand of scheduled
 * acquisitions, release reentry, and source readiness (Model D). Each model
 * records only the public facts needed for its law. Fixed scenarios for churn,
 * cancellation, failed replay, and progressive delivery have literal
 * expectations and no model; they live in includes-temporal.test.ts.
 * "Demand incarnation" is a model label for one interval of active logical
 * demand on a route. Reactivation starts another interval; the label does not
 * imply one physical acquisition or one provider transport. The fast/late
 * phase is a fixture clock around source startup, not an ordered query window.
 * fast-check schedules current and obsolete completions in new orders, while
 * fixed scheduler orders cover both directions.
 *
 * The production drivers use real Collections, compiled includes, applied
 * receipts, release callbacks, replay barriers, and source writes. They observe
 * live-query Collection readiness, preload settlement, visible rows, request
 * keys, release signals, and errors at each named boundary. Observation fields
 * named `ready` record `live.isReady()`; `preloadSettled` records whether the
 * preload promise fulfilled or rejected. The live-query architecture remains
 * the contract source.
 *
 * The fragmented-demand checks (requested key unions, abort signals, and
 * retained rows after rejection) are fixed scenarios with literal expectations.
 * They moved unchanged to includes-temporal.test.ts as supplemental coverage.
 *
 * Known omissions: these controlled adapters establish core demand and graph
 * behavior, not that a real provider honors abort or supplies the same applied
 * receipts. The scheduled history has two demand incarnations; it does not
 * establish arbitrary route churn or transport completion order. This file
 * does not judge framework render timing; the React Suspense test checks that
 * Suspense and `isReady` release together over a lagging source, and other
 * framework adapters rely on the same Collection readiness without their own
 * witness.
 */

function createColdComments(): {
  collection: Collection<Comment>
  loads: Array<LoadSubsetOptions>
} {
  const loads: Array<LoadSubsetOptions> = []
  const comments: Array<Comment> = [
    { id: 100, postId: 1, body: `one` },
    { id: 200, postId: 2, body: `two` },
  ]
  const collection = createCollection<Comment>({
    id: nextCollectionId(`temporal-comments`),
    getKey: (comment) => comment.id,
    syncMode: `on-demand`,
    sync: {
      sync: ({ begin, write, commit, markReady }) => ({
        loadSubset: (options) => {
          loads.push(options)
          const requested = new Set(correlationKeys([options], `postId`))
          begin()
          for (const comment of comments) {
            if (requested.has(comment.postId)) {
              write({ type: `insert`, value: comment })
            }
          }
          commit()
          markReady()
          return Promise.resolve()
        },
      }),
    },
  })
  return { collection, loads }
}

// Model A: initial-query readiness depends only on currently reachable demand.
type ReadinessObservation = {
  ready: boolean
  preloadSettled: boolean
  rowCount: number
  childLoadCount: number
  loadedPostIds: Array<number>
}

type ReadinessContext = {
  posts: Collection<Post>
  comments: Collection<Comment>
  live: ReturnType<typeof createLiveQueryCollection>
  loads: Array<LoadSubsetOptions>
  preload: PreloadState
  parentLoaded: Deferred<void>
  expected: ReadinessObservation
}

// Model A's prediction after the parent rows load: every reachable child demand
// settles, so the query is ready. One grouped child acquisition covers every
// selected parent key, and an empty parent set issues none.
function expectedReadinessObservation(
  initialPosts: ReadonlyArray<Post>,
): ReadinessObservation {
  return {
    ready: true,
    preloadSettled: true,
    rowCount: initialPosts.length,
    childLoadCount: initialPosts.length === 0 ? 0 : 1,
    loadedPostIds: initialPosts.map(({ id }) => id),
  }
}

function createReadinessDriver(
  initialPosts: ReadonlyArray<Post>,
): TraceDriver<never, ReadinessContext> {
  return {
    setup: () => {
      const { collection: postCollection, loaded: parentLoaded } =
        createColdPosts(initialPosts)
      const { collection: comments, loads } = createColdComments()
      const live = createLiveQueryCollection((q) =>
        q
          .from({ post: postCollection })
          .where(({ post }) => eq(post.authorId, `selected`))
          .select(({ post }) => ({
            id: post.id,
            comments: toArray(
              q
                .from({ comment: comments })
                .where(({ comment }) => eq(comment.postId, post.id)),
            ),
          })),
      )

      return {
        posts: postCollection,
        comments,
        live,
        loads,
        preload: { preloadSettled: false },
        parentLoaded,
        expected: expectedReadinessObservation(initialPosts),
      }
    },
    start: async (context) => {
      const preload = startPreload(context.live, context.preload)
      await context.parentLoaded.promise
      await preload
    },
    apply: () => undefined,
    cleanup: async ({ posts, comments, live, preload }) => {
      await finishTemporalCleanup(undefined, [
        () => live.cleanup(),
        () => finishPreload(preload),
        () => posts.cleanup(),
        () => comments.cleanup(),
      ])
    },
  }
}

const readinessProjection: TraceProjection<
  ReadinessContext,
  ReadinessObservation
> = {
  observe: ({ live, loads, preload }) => ({
    ready: live.isReady(),
    preloadSettled: preload.preloadSettled,
    rowCount: live.size,
    childLoadCount: loads.length,
    loadedPostIds: correlationKeys(loads, `postId`),
  }),
  recompute: ({ expected }) => expected,
  assertEqual: (observed, expected) => {
    expect(observed).toEqual(expected)
    return undefined
  },
}

async function expectReadinessMatches(
  posts: ReadonlyArray<Post>,
): Promise<void> {
  await runTrace({
    steps: [],
    driver: createReadinessDriver(posts),
    projection: readinessProjection,
  })
}

async function expectScheduledAcquisitionsRespectCurrentDemand(
  scheduler: Scheduler,
): Promise<void> {
  // The scheduler changes only acquisition promise settlement order. An aborted
  // acquisition cannot publish request-scoped rows for the reactivated demand.
  const { collection: posts, remove, add } = createRemovablePost()
  const requests: Array<{
    outcome: Promise<void>
    signal: AbortSignal | undefined
  }> = []
  const comments = createCollection<Comment>({
    id: nextCollectionId(`temporal-scheduled-generation-comments`),
    getKey: (comment) => comment.id,
    autoIndex: `eager`,
    defaultIndexType: BasicIndex,
    syncMode: `on-demand`,
    sync: {
      sync: ({ begin, write, commit, markReady }) => ({
        loadSubset: (options) => {
          const requestIndex = requests.length
          const signal = options.signal
          const outcome = scheduler
            .schedule(Promise.resolve(), `demand-${requestIndex}`)
            .then(() => {
              if (signal?.aborted) return
              begin()
              write({
                type: `insert`,
                value: {
                  id: requestIndex === 0 ? 100 : 200,
                  postId: 1,
                  body: requestIndex === 0 ? `obsolete` : `current`,
                },
              })
              commit()
              markReady()
            })
          requests.push({ outcome, signal })
          return outcome
        },
      }),
    },
  })
  const live = createPostsWithCommentsLive(posts, comments)
  const preload = live.preload()
  const observations: Array<ScheduledDemandObservation> = []

  let primaryFailure: CapturedFailure | undefined
  try {
    await flushPromises()
    expect(requests).toHaveLength(1)

    remove()
    await preload
    add()
    await flushPromises()
    expect(requests).toHaveLength(2)
    expect(requests[0]!.signal?.aborted).toBe(true)

    await scheduler.waitAll(async (task) => {
      await task()
      await flushPromises()
      // Copy this completion's public value. Later completions must not replace
      // it.
      observations.push({
        completed: scheduler
          .report()
          .filter(({ status }) => status === `resolved`)
          .map(({ label }) => label),
        ready: live.isReady(),
        rows: live.toArray.map(({ id, comments: rows }) => ({
          id,
          comments: rows.map(({ id: childId, body }) => ({
            id: childId,
            body,
          })),
        })),
      })
    })
    await Promise.all(requests.map(({ outcome }) => outcome))
    await flushPromises()

    expect(observations).toHaveLength(2)
    for (const [index, observation] of observations.entries()) {
      expectScheduledDemandObservation(observation, index)
    }
    expect(live.isReady()).toBe(true)
    expect(live.get(1)?.comments.map(({ id, body }) => ({ id, body }))).toEqual(
      [{ id: 200, body: `current` }],
    )
  } catch (error) {
    primaryFailure = { error }
  }
  await finishTemporalCleanup(primaryFailure, [
    () => scheduler.count() > 0 && scheduler.waitAll(),
    () => Promise.allSettled(requests.map(({ outcome }) => outcome)),
    () => live.cleanup(),
    () => Promise.allSettled([preload]),
    () => posts.cleanup(),
    () => comments.cleanup(),
  ])
}

async function expectDemandReactivationRetriesAfterReleaseFailure(
  keys: ReadonlyArray<number>,
): Promise<void> {
  let loadCount = 0
  let unloadCount = 0
  let allowUnload = false
  const requestedKeys: Array<Array<number>> = []
  const releaseError = new Error(`child release failed`)
  const comments = createCollection<Comment>({
    id: nextCollectionId(`temporal-release-retry-comments`),
    getKey: (comment) => comment.id,
    syncMode: `on-demand`,
    autoIndex: `eager`,
    defaultIndexType: BasicIndex,
    sync: {
      sync: ({ markReady }) => ({
        loadSubset: (options) => {
          loadCount += 1
          requestedKeys.push(correlationKeys([options], `postId`))
          markReady()
          return true
        },
        unloadSubset: () => {
          unloadCount += 1
          if (!allowUnload) throw releaseError
        },
      }),
    },
  })
  comments.createIndex((comment) => comment.postId)
  const subscription = comments.subscribeChanges(() => {}, {
    includeInitialState: false,
  })
  const controller = new SubsetDemandController()
  const plan: LazyDemandPlan = {
    SubsetDemandController,
    id: `release-failure-retry`,
    path: [`postId`],
    collectionId: comments.id,
    initialKeys: new Set(),
  }
  // Core reports the throwing release uncaught, once.
  const uncaught = captureMicrotaskErrors()

  let primaryFailure: CapturedFailure | undefined
  try {
    expect(
      controller.setDemand(subscription, plan, new Set(keys)),
    ).toMatchObject({ changed: true, empty: false })
    expect(loadCount).toBe(1)

    const retired = controller.setDemand(subscription, plan, new Set())
    expect(retired).toMatchObject({ changed: true, empty: true })
    expect(unloadCount).toBe(1)
    await flushPromises()
    expect(uncaught.errors).toEqual([releaseError])

    const reactivated = controller.setDemand(subscription, plan, new Set(keys))
    expectReleaseReentryObservation(
      {
        changed: reactivated.changed,
        empty: reactivated.empty,
        loadCount,
        requestedKeys,
      },
      keys,
    )
  } catch (error) {
    primaryFailure = { error }
  }
  allowUnload = true
  await finishTemporalCleanup(primaryFailure, [
    () => controller.clear(),
    () => subscription.unsubscribe(),
    () => comments.cleanup(),
    () => uncaught.restore(),
  ])
}

// Model D: source Collection readiness gates initial-query readiness only for
// an eager source.
//
// An on-demand source serves a consumer through subset acquisitions, so its
// settled demand is the evidence that the consumer's initial rows are present.
// Its own Collection readiness can lag that evidence: a progressive Electric
// source stays `loading` until its background full sync completes, while
// "the first query loads immediately (on-demand)" (TanStack DB 0.5 release
// post). An eager source serves no subset demand, so its Collection readiness
// is the only evidence. The architecture's initial-readiness law states this
// rule; this oracle is its oracle owner.
//
// The law has three kinds of consumer. A live-query Collection becomes ready,
// and its preload settles, at initial-query readiness. A one-shot read resolves
// at the same point with the rows held then: `queryOnce`, and a live query's
// `toArrayWhenReady()` and `stateWhenReady()`. Rows that are visible before
// readiness do not resolve a read. The `queryOnce` read starts with the
// trace. A live query's read starts right after `deliver`, when its rows are
// already visible; the live query itself preloads from the start. A read
// that starts after readiness resolves with the rows it sees then. An Effect with `skipInitial`
// suppresses every delta until the same point and delivers every later delta.
//
// Each on-demand cell also runs a metamorphic twin: the same consumer over an
// on-demand source that is ready from its start, receiving every other step.
// The law says an on-demand source's Collection readiness never changes what
// its consumer observes, so the two must agree at every checkpoint. The twin
// does not use the model's eager/on-demand rule, so it still rejects a wrong
// readiness design if that rule shares the mistake.
//
// The model keeps four facts for the lagging source: whether its initial row
// was delivered, whether the consumer's acquisition settled, whether the
// source Collection is ready, and which rows the source wrote after initial
// readiness. Each fact changes a promised observation. The consumer reaches
// initial readiness when every source satisfies its own rule: settled demand
// for an on-demand source, Collection readiness for an eager source. The other
// source in a shape is ready from the start and adds no condition. An
// unordered live query publishes delivered rows as a partial result before
// readiness. An ordered window of one, the highest id, stays unpublished until
// its acquisitions settle (atomic window publication). An Effect reports only
// rows written after initial readiness.
//
// The history grammar is exhaustive. For an on-demand source, `deliver` comes
// before `settle` (applied settlement) and `source-ready` takes any of three
// positions. For an eager source, `deliver` and `source-ready` take either
// order. Every base history then receives one `change`, a later source write of
// a second matching row, at every position. A change between `settle` and
// `source-ready` separates "initial readiness at settlement" from "initial
// readiness at full sync". `settle` completes every acquisition the consumer
// has issued, including an ordered window's continuation requests, because
// how many requests reach a window's fixed point is an implementation choice.
// The live-query shapes put the lagging source at a direct root, a
// single-result root, an ordered root window, a correlated include child,
// the lazy side of a join, an eager root that sets `syncMode: 'eager'`, and
// an eager root that leaves `syncMode` at its default. The Effect production path uses
// the direct, lazy-join, and both eager-root shapes; Effects over an ordered
// window or an include are not covered here. The eager roots are the nearby
// witnesses: a design that ignores source readiness entirely completes them
// too early, and one that exempts every source not configured as eager
// misses the default. A design that waits for every source's Collection
// readiness keeps the on-demand shapes waiting after their demand settles.
//
// Every on-demand history is also crossed with one disturbance before
// `settle`: a `truncate` of the lagging source, or a `rekey` of the join's or
// include's parent. Each retires the pending acquisition, which rejects with
// `AbortError`. The model's readiness rule is unchanged, because only current
// acquisitions count. An Effect that lets an obsolete rejection close
// suppression stays silent after readiness, and one that releases its hold
// without the truncate replacement reports rows too early. A live query that
// treats an aborted lazy-demand load as a failure enters error. Between a
// truncate and its settlement the replay barrier owns publication, so the
// model does not judge live-query rows there; the metamorphic twin does.
// The direct Effect also receives a fulfilled acquisition and a truncate in
// the same turn, before fulfillment observers run. The replacement's rows
// belong to initial suppression, while the first later matching write emits.
//
// The driver uses real Collections, a live-query preload or `createEffect`,
// and controlled source writes. Each step is followed by a timer turn. Each
// checkpoint compares the consumer's observation and the number of
// acquisitions; the ordered shape records only that it acquired. A rejected acquisition, source error, and later demand changes
// are outside this grammar; Models A to C, the Effect disposal oracle, and the
// subscription lifecycle oracle own them. The Electric live-query tests hold
// the receiving witnesses for a real progressive source and for an on-demand
// source that is ready before its subset loads.
type LaggingSourceMode = `on-demand` | `eager`

type LaggingSourceShape =
  | `direct`
  | `find-one`
  | `ordered`
  | `include`
  | `join`
  | `eager-root`
  | `eager-default`

type LaggingSourceConsumer =
  | `live-query`
  | `effect`
  | `query-once`
  | `to-array-when-ready`
  | `state-when-ready`

// One-shot reads share the read model: rows at initial-query readiness.
const isReadConsumer = (consumer: LaggingSourceConsumer): boolean =>
  consumer === `query-once` ||
  consumer === `to-array-when-ready` ||
  consumer === `state-when-ready`

type LaggingSourceStep =
  | `deliver`
  | `settle`
  | `source-ready`
  | `change`
  | `rekey`
  | `truncate`
  | `settle-and-truncate`
  | `deliver-replay`
  | `settle-replay`
  | `reload-pending-replay`
  | `obsolete-fulfills`
  | `obsolete-rejects`
  | `change-after-obsolete`

type LaggingSourceInitialReply = `literal` | `truncate before literal`

type LaggingSourceReach =
  | `held replay after same-turn initial fulfillment`
  | `direct replay settled with aborted initial transport unresolved`
  | `joined replay settled with aborted initial transport unresolved`
  | `reload settled after replacing a held initial replay`
  | `direct replay replaces a reentrant literal initial acquisition`
  | `joined replay replaces a reentrant literal initial acquisition`

const LAGGING_SOURCE_SHAPES: Record<LaggingSourceShape, LaggingSourceMode> = {
  direct: `on-demand`,
  'find-one': `on-demand`,
  ordered: `on-demand`,
  include: `on-demand`,
  join: `on-demand`,
  'eager-root': `eager`,
  'eager-default': `eager`,
}

const LAGGING_SOURCE_BASE_HISTORIES: Record<
  LaggingSourceMode,
  ReadonlyArray<ReadonlyArray<LaggingSourceStep>>
> = {
  'on-demand': [
    [`source-ready`, `deliver`, `settle`],
    [`deliver`, `source-ready`, `settle`],
    [`deliver`, `settle`, `source-ready`],
  ],
  eager: [
    [`source-ready`, `deliver`],
    [`deliver`, `source-ready`],
  ],
}

function laggingSourceHistories(
  mode: LaggingSourceMode,
): Array<Array<LaggingSourceStep>> {
  return LAGGING_SOURCE_BASE_HISTORIES[mode].flatMap((base) =>
    Array.from({ length: base.length + 1 }, (_, position) => [
      ...base.slice(0, position),
      `change` as const,
      ...base.slice(position),
    ]),
  )
}

// Every consumer also receives one disturbance before `settle`: `truncate`
// replaces the lagging source's rows, which retires and replays its pending
// acquisition, and `rekey` (join and include) moves the parent to a new key, which
// retires its pending lazy demand. Each obsolete acquisition rejects with
// `AbortError`. Neither may hold or close initial suppression; only the
// current acquisitions decide it.
function disturbedHistories(
  shape: LaggingSourceShape,
): Array<Array<LaggingSourceStep>> {
  const histories = laggingSourceHistories(LAGGING_SOURCE_SHAPES[shape])
  const disturbances: Array<LaggingSourceStep> =
    shape === `join` || shape === `include`
      ? [`rekey`, `truncate`]
      : LAGGING_SOURCE_SHAPES[shape] === `on-demand`
        ? [`truncate`]
        : []
  return [
    ...histories,
    ...disturbances.flatMap((disturbance) =>
      histories.flatMap((history) =>
        Array.from({ length: history.indexOf(`settle`) + 1 }, (_, position) => [
          ...history.slice(0, position),
          disturbance,
          ...history.slice(position),
        ]),
      ),
    ),
  ]
}

// Keep the initial delivery and the source-ready and ordinary-write positions.
// Replace its settlement with a same-turn truncate, one replay delivery, and
// the actual settlement that opens the initial gate.
function sameTurnReplayHistories(): Array<Array<LaggingSourceStep>> {
  return laggingSourceHistories(`on-demand`).map((history) =>
    history.flatMap((step) =>
      step === `settle`
        ? [`settle-and-truncate`, `deliver-replay`, `settle`]
        : [step],
    ),
  )
}

// The original transport can ignore abort indefinitely. Its signal and the
// newer replay's result, rather than its response, decide initial suppression.
function abortedInitialHistories(): Array<Array<LaggingSourceStep>> {
  return [false, true].flatMap((deliverInitial) =>
    [false, true].flatMap((readyBeforeReplay) =>
      [false, true].flatMap((reloadPendingReplay) =>
        ([undefined, `obsolete-fulfills`, `obsolete-rejects`] as const).map(
          (lateOutcome): Array<LaggingSourceStep> => [
            ...(readyBeforeReplay ? [`source-ready` as const] : []),
            ...(deliverInitial ? [`deliver` as const] : []),
            `truncate`,
            ...(reloadPendingReplay ? [`reload-pending-replay` as const] : []),
            `deliver-replay`,
            `settle-replay`,
            ...(readyBeforeReplay ? [] : [`source-ready` as const]),
            `change`,
            ...(lateOutcome === undefined
              ? []
              : [lateOutcome, `change-after-obsolete` as const]),
          ],
        ),
      ),
    ),
  )
}

// A literal first result has no transport to keep initial suppression open.
function literalInitialHistories() {
  return ([`literal`, `truncate before literal`] as const).flatMap(
    (initialReply) =>
      [false, true].map((earlyReady) => {
        const steps: Array<LaggingSourceStep> = []
        if (earlyReady) steps.push(`source-ready`)
        if (initialReply === `truncate before literal`)
          steps.push(`deliver-replay`, `settle-replay`)
        steps.push(`change`)
        if (!earlyReady) steps.push(`source-ready`)
        return { initialReply, steps }
      }),
  )
}

const INITIAL_POST_ID = 2

const CHANGED_POST_ID = 4

const REPLAY_POST_ID = 6
const LATE_CHANGE_POST_ID = 8

type LaggingSourceFacts = {
  delivered: boolean
  changed: boolean
  settled: boolean
  sourceReady: boolean
  disturbed: boolean
  parentId: number
  posts: Array<{ id: number; userId: number }>
  writtenAfterReadiness: Array<number>
  exitsAfterReadiness: number
  idsAtReadiness: Array<number> | undefined
  // A read started after `deliver`: the rows it owes, or `at-readiness` when
  // it started before readiness and so owes `idsAtReadiness`.
  readOwes: Array<number> | `at-readiness` | undefined
  replayPending: boolean
}

function initiallyReady(mode: LaggingSourceMode, facts: LaggingSourceFacts) {
  return mode === `on-demand` ? facts.settled : facts.sourceReady
}

type LiveQueryObservation = {
  ready: boolean
  preloadSettled: boolean
  // `null` between a truncate and its settlement: the replay barrier owns
  // publication there, so only the metamorphic twin compares those rows.
  postIds: Array<number> | null
  acquisitions: number
}

// A one-shot read waits for initial readiness, then returns the rows held at
// that moment; later writes do not change its result. The query is unordered,
// so the ids compare as a sorted set.
type ReadObservation = {
  resolvedIds: Array<number> | undefined
  acquisitions: number
}

type EffectObservation = {
  enteredPostIds: Array<number>
  otherEvents: number
  acquisitions: number
}

// An unordered shape publishes held rows as a partial result. The `find-one`
// shape is the reported trace (TanStack/db#2113): a single result filtered by
// the initial post's id, so the later change never matches it. The ordered
// shape keeps its window of one, the highest id, unpublished until its
// acquisition settles (atomic window publication).
function expectedLiveQueryObservation(
  shape: LaggingSourceShape,
  facts: LaggingSourceFacts,
): LiveQueryObservation {
  const mode = LAGGING_SOURCE_SHAPES[shape]
  const ready = initiallyReady(mode, facts)
  const heldIds = facts.posts
    .filter((post) => postMatchesShape(shape, facts, post))
    .map(({ id }) => id)
    .sort((a, b) => a - b)
  return {
    ready,
    preloadSettled: ready,
    postIds: facts.replayPending
      ? null
      : shape !== `ordered`
        ? heldIds
        : facts.settled
          ? heldIds.slice(-1)
          : [],
    acquisitions: mode === `on-demand` ? 1 : 0,
  }
}

function expectedReadObservation(
  consumer: LaggingSourceConsumer,
  mode: LaggingSourceMode,
  facts: LaggingSourceFacts,
): ReadObservation {
  return {
    resolvedIds:
      consumer === `query-once` || facts.readOwes === `at-readiness`
        ? facts.idsAtReadiness
        : facts.readOwes,
    acquisitions: mode === `on-demand` ? 1 : 0,
  }
}

function expectedEffectObservation(
  mode: LaggingSourceMode,
  facts: LaggingSourceFacts,
): EffectObservation {
  // One undisturbed, nonordered fixture has one source alias and one current
  // predicate/key, so its demand starts one adapter acquisition. In the lazy
  // equality join that acquisition is keyed: a broad ordinary startup snapshot
  // bypasses the demand plan (ARCHITECTURE, Demand grouping and Initial demand).
  // This counts adapter starts, not a provider's internal transport fanout.
  // observedAcquisitions deliberately judges only presence after disturbance
  // or ordered refinement, where several covering attempts may be required.
  return {
    enteredPostIds: [...facts.writtenAfterReadiness],
    otherEvents: facts.exitsAfterReadiness,
    acquisitions: mode === `on-demand` ? 1 : 0,
  }
}

// A written post reaches the consumer when it matches the current parent: the
// selected user for the join, or `userId = 2` for the root shapes. After
// initial readiness it enters the Effect; a left-join parent that showed no
// post also exits its unmatched row.
// A post belongs to a shape's result when it matches the shape's filter: its
// id for the single result, the current parent for the join and include, and
// `userId = 2` for the root shapes.
function postMatchesShape(
  shape: LaggingSourceShape,
  facts: LaggingSourceFacts,
  post: { id: number; userId: number },
): boolean {
  if (shape === `find-one`) return post.id === INITIAL_POST_ID
  return (
    post.userId ===
    (shape === `join` || shape === `include` ? facts.parentId : 2)
  )
}

function recordLaggingSourceWrite(
  shape: LaggingSourceShape,
  facts: LaggingSourceFacts,
  post: { id: number; userId: number },
): void {
  const matches = postMatchesShape(shape, facts, post)
  const parentShowedPost = facts.posts.some(
    ({ userId }) => userId === facts.parentId,
  )
  if (matches && initiallyReady(LAGGING_SOURCE_SHAPES[shape], facts)) {
    facts.writtenAfterReadiness.push(post.id)
    if (shape === `join` && !parentShowedPost) facts.exitsAfterReadiness += 1
  }
  facts.posts.push(post)
}

type LaggingPosts = {
  collection: Collection<ProgressivePost>
  acquisitions: Array<Deferred<void>>
  signals: Array<AbortSignal | undefined>
  write: (post: { id: number; userId: number }) => void
  truncate: () => void
  markReady: () => void
}

// The source never calls `markReady()` on its own. `write` inserts one post
// through a normal sync transaction; `truncate` replaces every row; `markReady`
// stands for the end of a background full sync. An acquisition whose signal
// aborts rejects with `AbortError`, as a source that can cancel must.
function createLaggingPosts(
  mode: LaggingSourceMode,
  explicitMode: boolean,
  readyAtStart = false,
  holdAborted = false,
  initialReply?: LaggingSourceInitialReply,
): LaggingPosts {
  const acquisitions: Array<Deferred<void>> = []
  const signals: Array<AbortSignal | undefined> = []
  let sync:
    | {
        begin: () => void
        write: (change: { type: `insert`; value: ProgressivePost }) => void
        commit: () => unknown
        markReady: () => void
        truncate: () => void
      }
    | undefined
  const collection = createCollection<ProgressivePost>({
    id: nextCollectionId(`temporal-lagging-posts`),
    getKey: (post) => post.id,
    ...(explicitMode ? { syncMode: mode } : {}),
    sync: {
      sync: ({ begin, write, commit, markReady, truncate }) => {
        sync = { begin, write, commit, markReady, truncate }
        if (readyAtStart) markReady()
        if (mode === `eager`) return undefined
        return {
          loadSubset: ({ signal }) => {
            const first = acquisitions.length === 0
            const acquisition = createDeferred<void>()
            acquisitions.push(acquisition)
            signals.push(signal)
            if (first && initialReply !== undefined) {
              if (initialReply === `truncate before literal`) {
                begin()
                truncate()
                expect(commit()).toBe(true)
              }
              acquisition.resolve()
              return true
            }
            if (!holdAborted)
              signal?.addEventListener(`abort`, () =>
                acquisition.reject(new LoadSubsetOperationAbortedError()),
              )
            return acquisition.promise
          },
        }
      },
    },
  })
  return {
    collection,
    acquisitions,
    signals,
    write: (post) => {
      sync!.begin()
      sync!.write({ type: `insert`, value: { ...post, title: `selected` } })
      sync!.commit()
    },
    truncate: () => {
      sync!.begin()
      sync!.truncate()
      sync!.commit()
    },
    markReady: () => sync!.markReady(),
  }
}

// Users holds only the selected parent. `rekey` replaces user 2 with user 3.
function createReadyUsers(): {
  collection: Collection<User>
  rekey: () => void
} {
  let sync:
    | {
        begin: () => void
        write: (change: { type: `insert` | `delete`; value: User }) => void
        commit: () => unknown
      }
    | undefined
  const collection = createCollection<User>({
    id: nextCollectionId(`temporal-ready-users`),
    getKey: (user) => user.id,
    sync: {
      sync: ({ begin, write, commit, markReady }) => {
        sync = { begin, write, commit }
        begin()
        write({ type: `insert`, value: { id: 2, name: `selected` } })
        commit()
        markReady()
      },
    },
  })
  return {
    collection,
    rekey: () => {
      sync!.begin()
      sync!.write({ type: `delete`, value: { id: 2, name: `selected` } })
      sync!.write({ type: `insert`, value: { id: 3, name: `selected` } })
      sync!.commit()
    },
  }
}

function laggingSourceQuery(
  shape: LaggingSourceShape,
  posts: Collection<ProgressivePost>,
  users: Collection<User> | undefined,
) {
  return (q: InitialQueryBuilder) => {
    if (
      shape === `direct` ||
      shape === `eager-root` ||
      shape === `eager-default`
    )
      return q.from({ post: posts }).where(({ post }) => eq(post.userId, 2))
    if (shape === `find-one`)
      return q
        .from({ post: posts })
        .where(({ post }) => eq(post.id, INITIAL_POST_ID))
        .findOne()
    if (shape === `ordered`)
      return q
        .from({ post: posts })
        .where(({ post }) => eq(post.userId, 2))
        .orderBy(({ post }) => post.id, `desc`)
        .limit(1)
    if (shape === `include`)
      return q.from({ user: users! }).select(({ user }) => ({
        id: user.id,
        posts: toArray(
          q.from({ post: posts }).where(({ post }) => eq(post.userId, user.id)),
        ),
      }))
    return q
      .from({ user: users! })
      .join({ post: posts }, ({ user, post }) => eq(user.id, post.userId))
      .select(({ user, post }) => ({ id: user.id, postId: post.id }))
  }
}

// Each shape projects a result row to the selected post ids it shows. An
// include parent and an unmatched join row show no post.
function rowPostIds(
  shape: LaggingSourceShape,
  row: Record<string, unknown>,
): Array<number> {
  if (shape === `include`)
    return (row.posts as Array<ProgressivePost>).map(({ id }) => id)
  if (shape === `join`)
    return typeof row.postId === `number` ? [row.postId] : []
  return [row.id as number]
}

// One consumer of a lagging source: a live query with its preload, or a
// `skipInitial` Effect with the deltas it reported.
type LaggingSourceConsumerState = {
  source: LaggingPosts
  resolvedIds: Array<number> | undefined
  live: ReturnType<typeof createLiveQueryCollection> | undefined
  preload: PreloadState
  effect: Effect | undefined
  enteredPostIds: Array<number>
  otherEvents: number
  // Starts a live query's `toArrayWhenReady()` or `stateWhenReady()` read.
  startRead: (() => void) | undefined
}

type LaggingSourceContext = {
  shape: LaggingSourceShape
  mode: LaggingSourceMode
  users: Collection<User> | undefined
  rekeyUsers: (() => void) | undefined
  facts: LaggingSourceFacts
  main: LaggingSourceConsumerState
  // The metamorphic twin reads an on-demand source that is ready from its
  // start and receives every other step. An on-demand source's Collection
  // readiness must not change what its consumer observes, so the two
  // consumers must agree at every checkpoint. The twin never consults the
  // model's mode rule; it compares production with production.
  twin: LaggingSourceConsumerState | undefined
}

function startLaggingSourceConsumer(
  consumer: LaggingSourceConsumer,
  shape: LaggingSourceShape,
  source: LaggingPosts,
  users: Collection<User> | undefined,
): LaggingSourceConsumerState {
  const state: LaggingSourceConsumerState = {
    source,
    resolvedIds: undefined,
    live: undefined,
    preload: { preloadSettled: false },
    effect: undefined,
    enteredPostIds: [],
    otherEvents: 0,
    startRead: undefined,
  }
  const query = laggingSourceQuery(shape, source.collection, users)
  if (consumer === `live-query`) {
    state.live = createLiveQueryCollection(query)
    void startPreload(state.live, state.preload)
  } else if (isReadConsumer(consumer)) {
    const resolve = (rows: ReadonlyArray<object>) => {
      state.resolvedIds = rows
        .flatMap((row) => rowPostIds(shape, row as Record<string, unknown>))
        .sort((a, b) => a - b)
    }
    if (consumer === `query-once`) {
      void queryOnce(query).then((rows) => resolve(rows as Array<object>))
    } else {
      const live = createLiveQueryCollection(query)
      state.live = live
      void startPreload(live, state.preload)
      state.startRead = () => {
        const read =
          consumer === `to-array-when-ready`
            ? live.toArrayWhenReady()
            : live.stateWhenReady().then((rows) => [...rows.values()])
        void read.then(resolve)
      }
    }
  } else {
    state.effect = createEffect({
      query,
      skipInitial: true,
      onBatch: (events) => {
        for (const event of events) {
          if (event.type === `enter`)
            state.enteredPostIds.push(...rowPostIds(shape, event.value))
          else state.otherEvents += 1
        }
      },
    })
  }
  return state
}

function applyLaggingSourceStep(
  step: LaggingSourceStep,
  { shape, main, twin, facts, rekeyUsers }: LaggingSourceContext,
): void {
  const sources = [main.source, ...(twin ? [twin.source] : [])]
  if (
    step === `deliver` ||
    step === `change` ||
    step === `deliver-replay` ||
    step === `change-after-obsolete`
  ) {
    const post = {
      id:
        step === `deliver`
          ? INITIAL_POST_ID
          : step === `deliver-replay`
            ? REPLAY_POST_ID
            : step === `change-after-obsolete`
              ? LATE_CHANGE_POST_ID
              : CHANGED_POST_ID,
      userId:
        step === `change` || step === `change-after-obsolete`
          ? facts.parentId
          : 2,
    }
    for (const source of sources) source.write(post)
    if (step === `deliver`) facts.delivered = true
    else if (step === `change`) facts.changed = true
    recordLaggingSourceWrite(shape, facts, post)
  } else if (step === `rekey`) {
    rekeyUsers!()
    facts.parentId = 3
    facts.disturbed = true
  } else if (step === `truncate` || step === `settle-and-truncate`) {
    for (const source of sources) {
      if (step === `settle-and-truncate`) {
        expect(source.acquisitions).toHaveLength(1)
        expect(source.acquisitions[0]!.isPending()).toBe(true)
        source.acquisitions[0]!.resolve()
      }
      source.truncate()
    }
    facts.posts = []
    facts.disturbed = true
    facts.replayPending = true
  } else if (step === `reload-pending-replay`) {
    for (const source of sources) void source.collection.reload()
  } else if (step === `settle` || step === `settle-replay`) {
    for (const source of sources) {
      source.acquisitions.forEach((acquisition, index) => {
        if (step === `settle` || !source.signals[index]?.aborted)
          acquisition.resolve()
      })
    }
    facts.settled = true
    facts.replayPending = false
  } else if (step === `obsolete-fulfills` || step === `obsolete-rejects`) {
    for (const source of sources) {
      source.acquisitions.forEach((acquisition, index) => {
        if (!source.signals[index]?.aborted) return
        if (step === `obsolete-fulfills`) acquisition.resolve()
        else acquisition.reject(new Error(`aborted initial transport rejected`))
      })
    }
  } else {
    // The twin's source has been ready since its start.
    main.source.markReady()
    facts.sourceReady = true
  }
  if (
    facts.idsAtReadiness === undefined &&
    initiallyReady(LAGGING_SOURCE_SHAPES[shape], facts)
  ) {
    facts.idsAtReadiness = facts.posts
      .filter((post) => postMatchesShape(shape, facts, post))
      .map(({ id }) => id)
      .sort((a, b) => a - b)
  }
}

function createLaggingSourceDriver(
  consumer: LaggingSourceConsumer,
  shape: LaggingSourceShape,
  holdAborted: boolean,
  initialReply: LaggingSourceInitialReply | undefined,
  reach: (state: LaggingSourceReach) => void,
): TraceDriver<LaggingSourceStep, LaggingSourceContext> {
  const mode = LAGGING_SOURCE_SHAPES[shape]
  return {
    setup: () => {
      const users =
        shape === `direct` ||
        shape === `find-one` ||
        shape === `ordered` ||
        shape === `eager-root` ||
        shape === `eager-default`
          ? undefined
          : createReadyUsers()
      const createSource = (readyAtStart: boolean) =>
        createLaggingPosts(
          mode,
          shape !== `eager-default`,
          readyAtStart,
          holdAborted,
          initialReply,
        )
      return {
        shape,
        mode,
        users: users?.collection,
        rekeyUsers: users?.rekey,
        facts: {
          delivered: false,
          changed: false,
          settled: initialReply === `literal`,
          sourceReady: false,
          disturbed: initialReply === `truncate before literal`,
          parentId: 2,
          posts: [],
          writtenAfterReadiness: [],
          exitsAfterReadiness: 0,
          idsAtReadiness: undefined,
          readOwes: undefined,
          replayPending: initialReply === `truncate before literal`,
        },
        main: startLaggingSourceConsumer(
          consumer,
          shape,
          createSource(false),
          users?.collection,
        ),
        twin:
          mode === `on-demand`
            ? startLaggingSourceConsumer(
                consumer,
                shape,
                createSource(true),
                users?.collection,
              )
            : undefined,
      }
    },
    start: async ({ main, twin }) => {
      await flushPromises()
      if (initialReply === undefined) return
      const reentered = initialReply === `truncate before literal`
      for (const { source } of [main, ...(twin ? [twin] : [])]) {
        expect(source.acquisitions).toHaveLength(reentered ? 2 : 1)
        expect(source.signals[0]?.aborted).toBe(reentered)
        expect(source.acquisitions[0]?.isPending()).toBe(false)
        if (reentered) expect(source.acquisitions[1]?.isPending()).toBe(true)
      }
      if (reentered)
        reach(
          shape === `direct`
            ? `direct replay replaces a reentrant literal initial acquisition`
            : `joined replay replaces a reentrant literal initial acquisition`,
        )
    },
    apply: async (step, context) => {
      applyLaggingSourceStep(step, context)
      await flushPromises()
      if (step === `deliver` && context.main.startRead) {
        const { facts } = context
        facts.readOwes =
          facts.idsAtReadiness === undefined
            ? `at-readiness`
            : facts.posts
                .filter((post) => postMatchesShape(context.shape, facts, post))
                .map(({ id }) => id)
                .sort((a, b) => a - b)
        context.main.startRead()
        context.twin?.startRead?.()
        await flushPromises()
      }
      // An ordered window may issue continuation requests to reach its fixed
      // point. `settle` completes that whole chain without new rows.
      const sources = [
        context.main.source,
        ...(context.twin ? [context.twin.source] : []),
      ]
      if (step === `settle-and-truncate`) {
        for (const source of sources) {
          expect(source.acquisitions).toHaveLength(2)
          expect(source.acquisitions[1]!.isPending()).toBe(true)
        }
        reach(`held replay after same-turn initial fulfillment`)
      }
      if (step === `reload-pending-replay`) {
        for (const source of sources) {
          expect(source.signals[1]?.aborted).toBe(true)
          expect(source.acquisitions[1]?.isPending()).toBe(true)
          expect(source.acquisitions.at(-1)?.isPending()).toBe(true)
        }
      }
      if (step === `settle-replay`) {
        for (const source of sources) {
          expect(source.acquisitions.length).toBeGreaterThan(1)
          expect(source.signals[0]?.aborted).toBe(true)
          expect(source.acquisitions[0]?.isPending()).toBe(
            initialReply === undefined,
          )
          expect(source.acquisitions.at(-1)?.isPending()).toBe(false)
        }
        if (initialReply === undefined)
          reach(
            shape === `direct`
              ? `direct replay settled with aborted initial transport unresolved`
              : `joined replay settled with aborted initial transport unresolved`,
          )
        if (sources.every(({ signals }) => signals[1]?.aborted))
          reach(`reload settled after replacing a held initial replay`)
      }
      while (
        step === `settle` &&
        sources.some((source) =>
          source.acquisitions.some(({ isPending }) => isPending()),
        )
      ) {
        for (const source of sources)
          for (const acquisition of source.acquisitions) acquisition.resolve()
        await flushPromises()
      }
    },
    cleanup: async ({ users, main, twin }) => {
      const states = [main, ...(twin ? [twin] : [])]
      for (const { source } of states)
        for (const acquisition of source.acquisitions) acquisition.resolve()
      await finishTemporalCleanup(
        undefined,
        states
          .flatMap(({ live, effect, source, preload }) => [
            () => live?.cleanup(),
            () => (live ? finishPreload(preload) : undefined),
            () => effect?.dispose(),
            () => source.collection.cleanup(),
          ])
          .concat([() => users?.cleanup()]),
      )
    },
  }
}

// The number of ordered requests needed to reach a window's fixed point, and
// of replacement requests after a disturbance, is an implementation choice.
// Those cells record only that the consumer acquired.
function observedAcquisitions(
  shape: LaggingSourceShape,
  facts: LaggingSourceFacts,
  source: LaggingPosts,
): number {
  const count = source.acquisitions.length
  return shape === `ordered` || facts.disturbed ? Math.min(count, 1) : count
}

function observeLaggingSourceConsumer(
  consumer: LaggingSourceConsumer,
  shape: LaggingSourceShape,
  facts: LaggingSourceFacts,
  state: LaggingSourceConsumerState,
): LiveQueryObservation | EffectObservation | ReadObservation {
  if (isReadConsumer(consumer))
    return {
      resolvedIds: state.resolvedIds,
      acquisitions: observedAcquisitions(shape, facts, state.source),
    }
  return consumer === `live-query`
    ? {
        ready: state.live!.isReady(),
        preloadSettled: state.preload.preloadSettled,
        postIds: (state.live!.toArray as Array<Record<string, unknown>>)
          .flatMap((row) => rowPostIds(shape, row))
          .sort((a, b) => a - b),
        acquisitions: observedAcquisitions(shape, facts, state.source),
      }
    : {
        enteredPostIds: [...state.enteredPostIds],
        otherEvents: state.otherEvents,
        acquisitions: observedAcquisitions(shape, facts, state.source),
      }
}

type LaggingSourceObservation =
  LiveQueryObservation | EffectObservation | ReadObservation

type LaggingSourceCheck = {
  observation: LaggingSourceObservation
  // Present only when the twin observed something else.
  twinDisagreement: LaggingSourceObservation | undefined
}

function laggingSourceProjection(
  consumer: LaggingSourceConsumer,
  shape: LaggingSourceShape,
): TraceProjection<LaggingSourceContext, LaggingSourceCheck> {
  return {
    observe: ({ facts, main, twin }) => {
      const observation = observeLaggingSourceConsumer(
        consumer,
        shape,
        facts,
        main,
      )
      const twinObservation =
        twin && observeLaggingSourceConsumer(consumer, shape, facts, twin)
      return {
        observation:
          facts.replayPending && `postIds` in observation
            ? { ...observation, postIds: null }
            : observation,
        twinDisagreement:
          twinObservation &&
          JSON.stringify(twinObservation) !== JSON.stringify(observation)
            ? twinObservation
            : undefined,
      }
    },
    recompute: ({ mode, facts }) => ({
      observation:
        consumer === `live-query`
          ? expectedLiveQueryObservation(shape, facts)
          : isReadConsumer(consumer)
            ? expectedReadObservation(consumer, mode, facts)
            : expectedEffectObservation(mode, facts),
      twinDisagreement: undefined,
    }),
    assertEqual: (observed, expected) => {
      oracleAssertion(`source readiness projection`, () =>
        expect(observed).toEqual(expected),
      )
      return undefined
    },
  }
}

async function expectLaggingSourceTraceMatches(
  consumer: LaggingSourceConsumer,
  shape: LaggingSourceShape,
  steps: ReadonlyArray<LaggingSourceStep>,
  initialReply: LaggingSourceInitialReply | undefined,
  reach: (state: LaggingSourceReach) => void,
): Promise<void> {
  await runTrace({
    steps,
    driver: createLaggingSourceDriver(
      consumer,
      shape,
      steps.includes(`settle-replay`),
      initialReply,
      reach,
    ),
    projection: laggingSourceProjection(consumer, shape),
  })
}

// Each generated campaign uses one grammar and one check in both campaigns. A
// seed-and-path replay selects only its requested random campaign.
function temporalCampaigns(property: string, fixedSeed: number) {
  return [
    {
      label: `fixed seed ${fixedSeed}`,
      test: oracleReplayTest(fcTest),
      options: oracleFixedSeed(fixedSeed, { numRuns: oracleRuns(20) }),
    },
    {
      label: `random or replayed seed`,
      test: oracleReplayTest(fcTest, property),
      options: oraclePropertyOptions(20, property),
    },
  ]
}

const readinessLaw = `Initial preload completes when every reachable demand is covered by a settled request: an empty outer relation does not wait for an undemanded child, and a demanded child loads before readiness.`
const demandSchedulingLaw = `An obsolete acquisition's settlement cannot add its child row or settle current readiness, in either completion order.`
const releaseReentryLaw = `A failed adapter release never suppresses the reacquisition of a later demand incarnation.`
const laggingSourceLaw = `Source Collection readiness gates initial-query readiness only for an eager source. An on-demand source reaches readiness when its current demand settles, even while an obsolete aborted transport remains unresolved. An undisturbed single-parent lazy equality join acquires its demanded key without an additional broad startup snapshot.`

const readinessFixedHistories = [
  { name: `an empty outer does not wait for an undemanded child`, posts: [] },
  {
    name: `loads a demanded child before becoming ready`,
    posts: [
      { id: 1, authorId: `selected`, title: `one` },
      { id: 2, authorId: `selected`, title: `two` },
    ],
  },
]

describe(`includes temporal oracle`, () => {
  // Grammar: one route is retired and reactivated, leaving one obsolete and
  // one current acquisition. The scheduler permutes their two completions.
  // Retire, reactivate, and completion order each distinguish the stale-demand
  // law; fixed orders below reconstruct both schedules. The two-task bound
  // excludes a third incarnation. A canceled source write is forbidden by the
  // fixture's signal guard, not treated as a valid completion.
  const demandScheduler = fc.scheduler()

  for (const campaign of temporalCampaigns(
    `includes-temporal.demand-scheduling`,
    1_658_301,
  )) {
    campaign.test.prop([demandScheduler], campaign.options)(
      `acquisition settlements preserve current demand with ${campaign.label}`,
      (
        ...args: Parameters<
          typeof expectScheduledAcquisitionsRespectCurrentDemand
        >
      ) => {
        oracleRoute(oracleRouteOf(campaign.options))
        return expectScheduledAcquisitionsRespectCurrentDemand(...args)
      },
    )
  }

  oracleProperty({
    id: `includes-temporal.demand-scheduling-orders`,
    law: {
      statement: demandSchedulingLaw,
      authority: `The demand, cancellation, progressive timing, and source readiness contracts in packages/db/src/query/live/ARCHITECTURE.md (initial readiness, stale demand, and applied settlement laws), stated at the start of this owner.`,
      limits: `The two enumerated completion orders of one obsolete and one current acquisition.`,
    },
    owns: [
      `src/collection/index.ts#createCollection`,
      `src/indexes/basic-index.ts`,
      `src/query/effect.ts#createEffect`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
      `src/query/live/subset-demand-controller.ts`,
      `src/query/query-once.ts#queryOnce`,
    ],
    histories: [{ order: [1, 2] }, { order: [2, 1] }],
    label: ({ order }) =>
      `observes every completion in fixed scheduler order [ ${order.join(`, `)} ]`,
    resolve: (history) => ({ ...history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(demandSchedulingLaw, plan, observe, () =>
        expectScheduledAcquisitionsRespectCurrentDemand(
          fc.schedulerFor([...plan.order]),
        ),
      ),
    check: forwardAssertionJudgment,
  })

  oracleProperty({
    id: `includes-temporal.readiness-fixed`,
    law: {
      statement: readinessLaw,
      authority: `The demand, cancellation, progressive timing, and source readiness contracts in packages/db/src/query/live/ARCHITECTURE.md (initial readiness, stale demand, and applied settlement laws), stated at the start of this owner.`,
      limits: `Two named outer relations: an empty outer and two rows demanding one selected child.`,
    },
    owns: [
      `src/collection/index.ts#createCollection`,
      `src/indexes/basic-index.ts`,
      `src/query/effect.ts#createEffect`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
      `src/query/live/subset-demand-controller.ts`,
      `src/query/query-once.ts#queryOnce`,
    ],
    histories: readinessFixedHistories,
    label: ({ name }) => name,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(readinessLaw, plan, observe, () =>
        expectReadinessMatches(plan.history.posts),
      ),
    check: forwardAssertionJudgment,
  })

  oracleProperty({
    id: `includes-temporal.release-reentry-fixed`,
    law: {
      statement: releaseReentryLaw,
      authority: `The demand, cancellation, progressive timing, and source readiness contracts in packages/db/src/query/live/ARCHITECTURE.md (initial readiness, stale demand, and applied settlement laws), stated at the start of this owner.`,
      limits: `The single-key fixed witness, the smallest history of the release-reentry grammar.`,
    },
    owns: [
      `src/collection/index.ts#createCollection`,
      `src/indexes/basic-index.ts`,
      `src/query/effect.ts#createEffect`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
      `src/query/live/subset-demand-controller.ts`,
      `src/query/query-once.ts#queryOnce`,
    ],
    histories: [
      {
        name: `reactivated demand retries after its prior release fails`,
        keys: [1],
      },
    ],
    label: ({ name }) => name,
    resolve: (history) => ({ ...history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(releaseReentryLaw, plan, observe, () =>
        expectDemandReactivationRetriesAfterReleaseFailure(plan.keys),
      ),
    check: forwardAssertionJudgment,
  })

  // Grammar: a nonempty unique key set is acquired, retired through a failed
  // adapter unload, then reacquired unchanged. The single-key fixed witness
  // reconstructs the smallest history. Varying values challenges request-key
  // preservation; varying cardinality challenges one grouped acquisition.
  // The domain is 1..5 distinct integers in [-3, 3]. An empty reactivation
  // does not satisfy the active-demand premise; duplicate keys are excluded
  // because the demand is a set. Removing retirement or reactivation removes
  // the law's distinguishing next action.
  const releaseKeys = fc.uniqueArray(fc.integer({ min: -3, max: 3 }), {
    minLength: 1,
    maxLength: 5,
  })

  for (const campaign of temporalCampaigns(
    `includes-temporal.release-reentry`,
    1_658_302,
  )) {
    campaign.test.prop([releaseKeys], campaign.options)(
      `failed release never suppresses a later demand incarnation with ${campaign.label}`,
      (
        ...args: Parameters<
          typeof expectDemandReactivationRetriesAfterReleaseFailure
        >
      ) => {
        oracleRoute(oracleRouteOf(campaign.options))
        return expectDemandReactivationRetriesAfterReleaseFailure(...args)
      },
    )
  }

  describe(`source Collection readiness gates only an eager source`, () => {
    const consumers: Record<
      LaggingSourceConsumer,
      ReadonlyArray<LaggingSourceShape>
    > = {
      'live-query': [
        `direct`,
        `find-one`,
        `ordered`,
        `include`,
        `join`,
        `eager-root`,
        `eager-default`,
      ],
      effect: [`direct`, `join`, `eager-root`, `eager-default`],
      'query-once': [`direct`, `eager-root`],
      'to-array-when-ready': [`direct`, `find-one`, `join`, `eager-root`],
      'state-when-ready': [`direct`, `find-one`, `eager-root`],
    }
    const cells = Object.entries(consumers).flatMap(([consumer, shapes]) =>
      shapes.flatMap((shape) =>
        [
          ...[
            ...disturbedHistories(shape),
            ...(consumer === `effect` && shape === `direct`
              ? sameTurnReplayHistories()
              : []),
            ...(consumer === `effect` &&
            (shape === `direct` || shape === `join`)
              ? abortedInitialHistories()
              : []),
          ].map((steps) => ({ steps, initialReply: undefined })),
          ...(consumer === `effect` && (shape === `direct` || shape === `join`)
            ? literalInitialHistories()
            : []),
        ].map(({ steps, initialReply }) => ({
          consumer: consumer as LaggingSourceConsumer,
          shape,
          steps,
          initialReply,
          history: [initialReply, ...steps].filter(Boolean).join(` → `),
        })),
      ),
    )
    oracleProperty({
      id: `includes-temporal.lagging-source`,
      law: {
        statement: laggingSourceLaw,
        authority: `The demand, cancellation, progressive timing, and source readiness contracts in packages/db/src/query/live/ARCHITECTURE.md (initial readiness, stale demand, applied settlement, Demand grouping and ownership, and Initial demand), stated at the start of this owner.`,
        limits: `The enumerated consumer, shape, and disturbed-history cells over controlled source Collections. Exact initial acquisition counts cover one source alias and one current predicate/key in an undisturbed nonordered fixture. Ordered refinement and disturbance judge acquisition presence instead; this is no bound on a provider's internal transport fanout or on independently owned requests.`,
      },
      owns: [
        `src/collection/index.ts#createCollection`,
        `src/indexes/basic-index.ts`,
        `src/query/effect.ts#createEffect`,
        `src/query/live-query-collection.ts#createLiveQueryCollection`,
        `src/query/live/subset-demand-controller.ts`,
        `src/query/query-once.ts#queryOnce`,
      ],
      histories: {
        enumerated: cells,
        states: [
          `held replay after same-turn initial fulfillment`,
          `direct replay settled with aborted initial transport unresolved`,
          `joined replay settled with aborted initial transport unresolved`,
          `reload settled after replacing a held initial replay`,
          `direct replay replaces a reentrant literal initial acquisition`,
          `joined replay replaces a reentrant literal initial acquisition`,
        ],
      },
      label: ({ consumer, shape, history }) =>
        `${consumer} ${shape}: ${history}`,
      resolve: (cell) => ({ ...cell }),
      model: recordedAssertionJudgment,
      driver: async (plan, observe) => {
        const reached = new Set<LaggingSourceReach>()
        await recordAssertionJudgment(laggingSourceLaw, plan, observe, () =>
          expectLaggingSourceTraceMatches(
            plan.consumer,
            plan.shape,
            plan.steps,
            plan.initialReply,
            (state) => reached.add(state),
          ),
        )
        for (const state of reached) observe(`reach`, state)
      },
      check: forwardAssertionJudgment,
    })
  })

  // Grammar: one parent receives 2..4 distinct-key children while its acquisition
  // promise is pending; a sibling stays empty. Every prefix, including zero, is a
  // public checkpoint in both inline forms. The two-child minimum reconstructs
  // the first partial prefix and its continuation. Removing the hold loses the
  // before-settlement law; removing the empty sibling loses its empty-value
  // check. Bodies are strings of length 0..8, including duplicates and empty
  // strings. Reusing a child public key or delivering after settlement is
  // outside this legal history; longer prefixes remain untested here.
  const partialBodies = fc.array(fc.string({ maxLength: 8 }), {
    minLength: 2,
    maxLength: 4,
  })

  for (const campaign of temporalCampaigns(
    `includes-temporal.partial-values`,
    1_658_303,
  )) {
    campaign.test.prop([partialBodies], campaign.options)(
      `publishes each partial child prefix before the acquisition promise fulfills with ${campaign.label}`,
      async (bodies) => {
        oracleRoute(oracleRouteOf(campaign.options))
        for (const form of [`array`, `materialized`] as const) {
          const parents = createMutablePosts([
            { id: 1, authorId: `selected`, title: `Receiving children` },
            { id: 2, authorId: `selected`, title: `Empty sibling` },
          ])
          const acquired = createDeferred<void>()
          const settled = createDeferred<void>()
          const requested = new Set<number>()
          let deliver!: (row: Comment) => Promise<void>
          let complete!: () => void
          const children = createCollection<Comment>({
            id: nextCollectionId(`partial-children`),
            getKey: (row) => row.id,
            syncMode: `on-demand`,
            sync: {
              sync: ({ begin, write, commit, markReady }) => {
                deliver = async (value) => {
                  begin()
                  write({ type: `insert`, value })
                  await commit()
                }
                complete = () => {
                  markReady()
                  settled.resolve()
                }
                return {
                  loadSubset: (options) => {
                    for (const key of correlationKeys([options], `postId`))
                      requested.add(key)
                    acquired.resolve()
                    return settled.promise
                  },
                }
              },
            },
          })
          // Keep wrappers concrete at compilation. The query builder does not
          // accept a union of wrapper types as its result.
          const live =
            form === `array`
              ? createLiveQueryCollection((q) =>
                  q.from({ post: parents.collection }).select(({ post }) => ({
                    id: post.id,
                    children: toArray(
                      q
                        .from({ child: children })
                        .where(({ child }) => eq(child.postId, post.id))
                        .orderBy(({ child }) => child.id),
                    ),
                  })),
                )
              : createLiveQueryCollection((q) =>
                  q.from({ post: parents.collection }).select(({ post }) => ({
                    id: post.id,
                    children: materialize(
                      q
                        .from({ child: children })
                        .where(({ child }) => eq(child.postId, post.id))
                        .orderBy(({ child }) => child.id),
                    ),
                  })),
                )
          const preload: PreloadState = { preloadSettled: false }
          startPreload(live, preload)
          const expected: Array<Comment> = []
          const observe = () =>
            live.toArray
              .map((row) => ({
                id: row.id,
                children: row.children.map(({ id, postId, body }) => ({
                  id,
                  postId,
                  body,
                })),
              }))
              .sort((a, b) => a.id - b.id)
          const assertRows = (actual: ReturnType<typeof observe>) => {
            expect(actual).toEqual([
              { id: 1, children: expected },
              { id: 2, children: [] },
            ])
          }
          let primaryFailure: CapturedFailure | undefined
          try {
            await acquired.promise
            await flushPromises()
            expect([...requested].sort()).toEqual([1, 2])
            for (let count = 0; count <= bodies.length; count++) {
              if (count > 0) {
                const row = { id: count, postId: 1, body: bodies[count - 1]! }
                expected.push(row)
                await deliver(row)
              }
              const actual = observe()
              assertRows(actual)
              if (count === 1) {
                const lostPrefix = structuredClone(actual)
                lostPrefix[0]!.children = []
                const wrongValue = structuredClone(actual)
                wrongValue[0]!.children[0]!.body += `corrupt`
                for (const bad of [
                  lostPrefix,
                  wrongValue,
                  actual.slice(0, 1),
                ]) {
                  expect(() => assertRows(bad)).toThrowError(
                    expect.objectContaining({ name: `AssertionError` }),
                  )
                }
              }
              expect(live.isReady()).toBe(false)
              expect(preload.preloadSettled).toBe(false)
            }
            complete()
            await finishPreload(preload)
            expect(live.isReady()).toBe(true)
            assertRows(observe())
          } catch (error) {
            primaryFailure = { error }
          }
          settled.resolve()
          await finishTemporalCleanup(primaryFailure, [
            () => live.cleanup(),
            () => preload.preloadOutcome,
            () => parents.collection.cleanup(),
            () => children.cleanup(),
          ])
        }
      },
    )
  }
})
