import { fc } from '@fast-check/vitest'
import { afterAll, beforeAll, describe, expect } from 'vitest'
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
import { differs, oracleProperty, pass } from '../oracle-config.js'
import {
  retainOracleCleanupObservation,
  withOracleCleanup,
} from '../oracle-cleanup.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
  rethrowOracleFailure,
} from '../oracle-assertion-adapter.js'
import { captureMicrotaskErrors, flushPromises } from '../utils.js'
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
import type { ScheduledDemandObservation } from './includes-temporal-check-oracle.js'
import type { Collection } from '../../src/collection/index.js'
import type { Deferred } from '../../src/deferred.js'
import type { LoadSubsetOptions } from '../../src/types.js'
import type { LazyDemandPlan } from '../../src/query/compiler/joins.js'
import type { Effect } from '../../src/query/effect.js'
import type { InitialQueryBuilder } from '../../src/query/builder/index.js'
import type { TraceDriver, TraceProjection } from '../trace-runner.js'
import type { Scheduler } from 'fast-check'
import type { Observation, Verdict } from '../oracle-property.js'
import type {
  CapturedFailure,
  Comment,
  Post,
  PreloadState,
  ProgressivePost,
  User,
} from './includes-temporal-support.js'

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
 *    A static parent filter seeds child demand before parent delivery when
 *    no enclosing window suppresses that demand.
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
    oracleAssertion(`initial scheduled acquisition`, () =>
      expect(requests).toHaveLength(1),
    )

    remove()
    await preload
    add()
    await flushPromises()
    oracleAssertion(`reactivated scheduled acquisition`, () =>
      expect(requests).toHaveLength(2),
    )
    oracleAssertion(`retired scheduled acquisition aborted`, () =>
      expect(requests[0]!.signal?.aborted).toBe(true),
    )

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

    oracleAssertion(`both scheduled completions observed`, () =>
      expect(observations).toHaveLength(2),
    )
    for (const [index, observation] of observations.entries()) {
      expectScheduledDemandObservation(observation, index)
    }
    oracleAssertion(`scheduled final readiness`, () =>
      expect(live.isReady()).toBe(true),
    )
    oracleAssertion(`scheduled final child rows`, () =>
      expect(
        live.get(1)?.comments.map(({ id, body }) => ({ id, body })),
      ).toEqual([{ id: 200, body: `current` }]),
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
    const acquired = controller.setDemand(subscription, plan, new Set(keys))
    oracleAssertion(`initial release demand acquisition`, () =>
      expect(acquired).toMatchObject({ changed: true, empty: false }),
    )
    oracleAssertion(`one initial release demand acquisition`, () =>
      expect(loadCount).toBe(1),
    )

    const retired = controller.setDemand(subscription, plan, new Set())
    oracleAssertion(`demand retirement`, () =>
      expect(retired).toMatchObject({ changed: true, empty: true }),
    )
    oracleAssertion(`one failed adapter unload`, () =>
      expect(unloadCount).toBe(1),
    )
    await flushPromises()
    oracleAssertion(`release failure reported uncaught`, () =>
      expect(uncaught.errors).toEqual([releaseError]),
    )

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

// The retention half of the churn law, at the acquisition boundary. Every
// adapter request, unload, and acquisition-signal abort the driver can see.
type ReplayRetentionTrace = {
  requests: Array<Array<number>>
  unloads: Array<Array<number>>
  // The retired key's replay acquisition: a retired segment leaves at once.
  retiredReplayLoadAbortedAtContraction: boolean
  // The superseded segment's replay acquisition at each later cut. The churn
  // law holds it until the retried union applies, wherever the replay's
  // verdict lands between those cuts. The retry's own start is a cut too:
  // a replacement retires the superseded coverage only at its applied
  // settlement, never when the retry is issued.
  supersededReplayLoadAborted: {
    afterRejection: boolean
    afterVerdict: boolean
    atRetryStart: boolean
    afterRetryApplies: boolean
  }
  // Every unload through the retry's start: the failed replacement's own
  // dead lease leaves with the demand change; the superseded lease stays.
  unloadsAtRetryStart: Array<Array<number>>
}

// Drives the demand controller against a real subscription's public truncate
// replay: established growth, the replay's lease handoff, a churn
// contraction that starts the union replacement during the open replay, the
// union's rejection, the verdict, and the retry. It records the trace; the
// model states the lawful trace from the history and the churn law alone.
async function driveReplayReplacementRetention(churn: {
  established: ReadonlyArray<number>
  retire: number
  growth: number
}): Promise<ReplayRetentionTrace & { cleanupErrors?: ReadonlyArray<string> }> {
  const requests: Array<{
    deferred: Deferred<void>
    outcome: Promise<void>
    keys: Array<number>
    signal: AbortSignal | undefined
  }> = []
  const unloads: Array<Array<number>> = []
  let childParams!: {
    begin: () => void
    commit: () => void
    truncate: (options?: { markReady?: boolean }) => void
    markReady: () => void
  }
  const comments = createCollection<Comment>({
    id: nextCollectionId(`temporal-replay-retention-comments`),
    getKey: (comment) => comment.id,
    syncMode: `on-demand`,
    sync: {
      sync: (params) => {
        childParams = params
        params.markReady()
        return {
          loadSubset: (options) => {
            const deferred = createDeferred<void>()
            const outcome = deferred.promise.then(() => {
              if (!options.signal?.aborted) params.markReady()
            })
            requests.push({
              deferred,
              outcome,
              keys: correlationKeys([options], `postId`),
              signal: options.signal,
            })
            return outcome
          },
          unloadSubset: (options) => {
            unloads.push(correlationKeys([options], `postId`))
          },
        }
      },
    },
  })
  const subscription = comments.subscribeChanges(() => {}, {
    includeInitialState: false,
  })
  const controller = new SubsetDemandController()
  const plan: LazyDemandPlan = {
    SubsetDemandController,
    id: `replay-retention`,
    path: [`postId`],
    collectionId: comments.id,
    initialKeys: new Set(),
  }
  const settle = async (index: number, ready: Promise<unknown> | true) => {
    requests[index]!.deferred.resolve()
    await requests[index]!.outcome
    if (ready instanceof Promise) await ready
    await flushPromises()
  }
  return retainOracleCleanupObservation(async (): Promise<
    ReplayRetentionTrace & { cleanupErrors?: ReadonlyArray<string> }
  > => {
    const kept = churn.established.filter((key) => key !== churn.retire)
    const union = [...kept, churn.growth]
    for (let size = 1; size <= churn.established.length; size++) {
      const update = controller.setDemand(
        subscription,
        plan,
        new Set(churn.established.slice(0, size)),
      )
      await settle(requests.length - 1, update.ready)
    }

    // The truncate replay re-acquires every established segment in demand
    // order and holds publication until the replay's loads settle.
    childParams.begin()
    childParams.truncate({ markReady: false })
    childParams.commit()
    await flushPromises()
    const replayAt = (key: number) =>
      requests[churn.established.length + churn.established.indexOf(key)]!
    const replayedRetired = replayAt(churn.retire)
    const replayedSuperseded = replayAt(kept[0]!)
    const replacementIndex = churn.established.length * 2

    // The contraction starts one union replacement during the open replay:
    // it supersedes the kept segments and retires the rest at once.
    const replacement = controller.setDemand(subscription, plan, new Set(union))
    if (!(replacement.ready instanceof Promise)) {
      throw new Error(`Expected replacement demand to be asynchronous`)
    }
    const retiredReplayLoadAbortedAtContraction =
      replayedRetired.signal?.aborted === true

    // The union rejects while the replay's re-acquisition of the superseded
    // segment is still held.
    const failure = new Error(`replacement failed`)
    requests[replacementIndex]!.deferred.reject(failure)
    await requests[replacementIndex]!.outcome.catch(() => undefined)
    await replacement.ready
    await flushPromises()
    const afterRejection = replayedSuperseded.signal?.aborted === true

    // The replay's remaining held load settles: its verdict fails, and the
    // superseded segment's acquisition stays live through it.
    await settle(replacementIndex - 1, true)
    const afterVerdict = replayedSuperseded.signal?.aborted === true

    // A later demand retries the same union; the retried union's applied
    // settlement retires the superseded coverage. At the retry's start the
    // superseded lease must still be live and installed.
    const retry = controller.setDemand(subscription, plan, new Set(union))
    const atRetryStart = replayedSuperseded.signal?.aborted === true
    const unloadsAtRetryStart = [...unloads]
    await settle(requests.length - 1, retry.ready)
    const afterRetryApplies = replayedSuperseded.signal?.aborted === true

    return {
      requests: requests.map(({ keys }) => keys),
      unloads: [...unloads],
      retiredReplayLoadAbortedAtContraction,
      supersededReplayLoadAborted: {
        afterRejection,
        afterVerdict,
        atRetryStart,
        afterRetryApplies,
      },
      unloadsAtRetryStart,
    }
  }, [
    () => {
      for (const request of requests) request.deferred.resolve()
      return Promise.allSettled(requests.map(({ outcome }) => outcome))
    },
    () => controller.clear(),
    () => subscription.unsubscribe(),
    () => comments.cleanup(),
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
      expect(observed).toEqual(expected)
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

// Each generated campaign is an `oracleProperty` with one grammar and one
// check in its fixed-seed and random campaigns.

const readinessLaw = `Initial preload completes when every reachable demand is covered by a settled request: an empty outer relation does not wait for an undemanded child, and a demanded child loads before readiness.`
const demandSchedulingLaw = `An obsolete acquisition's settlement cannot add its child row or settle current readiness, in either completion order.`
const releaseReentryLaw = `A failed adapter release never suppresses the reacquisition of a later demand incarnation.`
const laggingSourceLaw = `Source Collection readiness gates initial-query readiness only for an eager source. An on-demand source reaches readiness when its current demand settles, even while an obsolete aborted transport remains unresolved.`
const partialValuesLaw = `While a child acquisition is pending, each delivered child prefix is published to its parent in both inline forms, an empty sibling stays empty, and the query is not ready until the acquisition settles.`
const temporalAuthority = `The demand, cancellation, progressive timing, and source readiness contracts in packages/db/src/query/live/ARCHITECTURE.md (initial readiness, stale demand, and applied settlement laws), stated at the start of this owner.`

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

// Teardown belongs beside the public cut, not inside its product value. Keep
// the product mismatch primary when both fail, with distinct cleanup details.
function checkTemporalObservation(
  trace: ReadonlyArray<Observation>,
  checkpoint: string,
  law: string,
  expected: unknown,
): Verdict {
  const cleanup = trace.find(
    (entry) => entry.checkpoint === `cleanup diagnostics`,
  )
  const mismatch = differs(
    checkpoint,
    law,
    trace.find((entry) => entry.checkpoint === checkpoint)?.value,
    expected,
  )
  if (mismatch?.kind === `violation`)
    return cleanup
      ? {
          ...mismatch,
          difference: `${mismatch.difference}\nSecondary cleanup diagnostics: ${JSON.stringify(cleanup.value)}`,
        }
      : mismatch
  if (cleanup)
    throw new Error(`Oracle cleanup failed`, { cause: cleanup.value })
  return pass
}

describe(`includes temporal oracle`, () => {
  // A literal parent filter names the child's demand even before the parent
  // arrives. The architecture's static-demand rule starts that acquisition
  // for an unwindowed query. An ordered zero limit shows no parent and seeds
  // no child demand. Both Collection preload and Effect startup receive this
  // rule; neither fixture delivers a parent row before the comparison.
  oracleProperty({
    id: `includes-temporal.static-initial-demand`,
    law: {
      statement: `A statically filtered unwindowed parent starts its child demand before parent delivery, while an ordered zero limit starts no child demand, through Collection and Effect consumers.`,
      authority: `ARCHITECTURE.md External boundaries / Physical planning and work, static-filter child demand, and normative initial-demand law 10.`,
      limits: `One numeric equality key, one inline child relation, an empty parent source with a held initial acquisition, and a literal-true child acquisition. No findOne, nonzero window, asynchronous child fulfillment, replay, or real-provider delivery.`,
    },
    owns: [
      `src/query/live/collection-config-builder.ts#CollectionConfigBuilder.subscribeToAllCollections`,
      `src/query/effect.ts#EffectPipelineRunner.start`,
    ],
    histories: {
      arbitrary: fc.record({
        consumer: fc.constantFrom(`collection` as const, `effect` as const),
        key: fc.integer({ min: 1, max: 4 }),
        zero: fc.boolean(),
      }),
      runs: 100,
      fixedSeeds: [20261215],
      states: [
        `collection static demand before parent delivery`,
        `collection zero limit before parent delivery`,
        `effect static demand before parent delivery`,
        `effect zero limit before parent delivery`,
      ],
      constructed: [
        {
          name: `Collection static demand`,
          enters: [`collection static demand before parent delivery`],
          build: (base) => ({
            ...base,
            consumer: `collection` as const,
            zero: false,
          }),
        },
        {
          name: `Collection zero limit`,
          enters: [`collection zero limit before parent delivery`],
          build: (base) => ({
            ...base,
            consumer: `collection` as const,
            zero: true,
          }),
        },
        {
          name: `Effect static demand`,
          enters: [`effect static demand before parent delivery`],
          build: (base) => ({
            ...base,
            consumer: `effect` as const,
            zero: false,
          }),
        },
        {
          name: `Effect zero limit`,
          enters: [`effect zero limit before parent delivery`],
          build: (base) => ({
            ...base,
            consumer: `effect` as const,
            zero: true,
          }),
        },
      ],
    },
    // The expected acquisition follows the literal key and outer extent,
    // independently of static-key extraction or the compiler's demand plan.
    model: ({ key, zero }) => ({
      requests: zero ? [] : [[key]],
      parentSize: 0,
      heldParentPremise: true,
      error: null,
    }),
    driver: async ({ consumer, key, zero }, observe) => {
      const held = createDeferred<void>()
      let parentRequests = 0
      const requests: Array<Array<number>> = []
      const parents = createCollection<{ id: number }>({
        id: nextCollectionId(`static-parent`),
        getKey: (row) => row.id,
        gcTime: 0,
        syncMode: `on-demand`,
        autoIndex: `eager`,
        defaultIndexType: BasicIndex,
        sync: {
          sync: ({ markReady }) => {
            markReady()
            return {
              loadSubset: () => {
                parentRequests++
                return held.promise
              },
            }
          },
        },
      })
      const children = createCollection<{ id: number; parentId: number }>({
        id: nextCollectionId(`static-child`),
        getKey: (row) => row.id,
        gcTime: 0,
        syncMode: `on-demand`,
        autoIndex: `eager`,
        defaultIndexType: BasicIndex,
        sync: {
          sync: ({ markReady }) => {
            markReady()
            return {
              loadSubset: (options) => {
                requests.push(correlationKeys([options], `parentId`))
                return true
              },
            }
          },
        },
      })
      const query = (q: InitialQueryBuilder) => {
        const selected = q
          .from({ parent: parents })
          .where(({ parent }) => eq(parent.id, key))
          .select(({ parent }) => ({
            id: parent.id,
            children: toArray(
              q
                .from({ child: children })
                .where(({ child }) => eq(child.parentId, parent.id)),
            ),
          }))
        return zero
          ? selected.orderBy(({ parent }) => parent.id).limit(0)
          : selected
      }
      const startLive = () => createLiveQueryCollection(query)
      let live: ReturnType<typeof startLive> | undefined
      let effect: Effect | undefined
      let preload: Promise<unknown> | undefined
      const result = await retainOracleCleanupObservation<{
        requests: Array<Array<number>>
        parentSize: number
        heldParentPremise: boolean
        error: string | null
        cleanupErrors?: ReadonlyArray<string>
      }>(async () => {
        let error: string | null = null
        try {
          if (consumer === `collection`) {
            live = startLive()
            preload = live.preload().catch((failure: unknown) => {
              rethrowOracleFailure(failure)
              error =
                failure instanceof Error ? failure.message : String(failure)
            })
          } else effect = createEffect({ query, onBatch: () => {} })
          await Promise.resolve()
          await Promise.resolve()
        } catch (failure) {
          rethrowOracleFailure(failure)
          error = failure instanceof Error ? failure.message : String(failure)
        }
        const parentSize = parents.size
        const heldParentPremise = zero || parentRequests > 0
        if (error === null && parentSize === 0 && heldParentPremise)
          observe(
            `reach`,
            `${consumer} ${zero ? `zero limit` : `static demand`} before parent delivery`,
          )
        return {
          requests: requests.map((request) => [...request]),
          parentSize,
          heldParentPremise,
          error,
        }
      }, [
        () => live?.cleanup(),
        () => effect?.dispose(),
        () => {
          held.resolve()
          return preload
        },
        () => parents.cleanup(),
        () => children.cleanup(),
      ])
      const { cleanupErrors, ...observation } = result
      observe(`before parent delivery`, observation)
      if (cleanupErrors?.length) observe(`cleanup diagnostics`, cleanupErrors)
    },
    check: (_plan, trace, expected) =>
      checkTemporalObservation(
        trace,
        `before parent delivery`,
        `static child demand`,
        expected,
      ),
    calibrations: [
      {
        name: `a static child acquisition is omitted`,
        history: { constructed: `Collection static demand` },
        law: `static child demand`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `before parent delivery`
              ? {
                  ...entry,
                  value: {
                    requests: [],
                    parentSize: 0,
                    heldParentPremise: true,
                    error: null,
                  },
                }
              : entry,
          ),
      },
      {
        name: `a zero limit starts child demand`,
        history: { constructed: `Effect zero limit` },
        law: `static child demand`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `before parent delivery`
              ? {
                  ...entry,
                  value: {
                    requests: [[1]],
                    parentSize: 0,
                    heldParentPremise: true,
                    error: null,
                  },
                }
              : entry,
          ),
      },
    ],
  })

  describe(`unchanged covered demand`, () => {
    let comments: Collection<Comment>
    let requests: Array<Array<number>> = []
    // Source startup reads the GC clock even with GC disabled. Prepare its
    // ready lifecycle before the campaign, then measure only controller work
    // over that stable source. Each history still owns its subscription and
    // every acquisition; the suite releases the empty source after all cuts.
    beforeAll(() => {
      comments = createCollection<Comment>({
        id: nextCollectionId(`unchanged-demand`),
        getKey: (row) => row.id,
        gcTime: 0,
        startSync: true,
        syncMode: `on-demand`,
        autoIndex: `eager`,
        defaultIndexType: BasicIndex,
        sync: {
          sync: ({ markReady }) => {
            markReady()
            return {
              loadSubset: (options) => {
                requests.push(correlationKeys([options], `postId`))
                return true
              },
            }
          },
        },
      })
      comments.createIndex((row) => row.postId)
    })
    afterAll(() => comments.cleanup())
    // Growth loads only uncovered keys (architecture law 10). Once a literal
    // synchronous result covers a key set, repeating that demand needs no new
    // acquisition. The supplied Set's identity does not change this rule.
    // The pure model reads only the requested keys; the real subscription
    // records every adapter call, including a redundant call. No timer flush
    // runs here, so the framework can judge the shortcut's deterministic work.
    oracleProperty({
      id: `includes-temporal.unchanged-demand-work`,
      law: {
        statement: `Repeating successfully covered lazy demand acquires no additional keys, whether the caller reuses its Set or supplies a fresh Set with the same membership.`,
        authority: temporalAuthority,
        limits: `Direct SubsetDemandController and real Collection subscriptions; 1..4 distinct numeric keys, 1..4 repetitions and literal-true acquisition. No failed, replayed or asynchronous acquisition, compiled forwarding, or provider behavior.`,
      },
      owns: [`src/query/live/subset-demand-controller.ts`],
      work: { ratio: 1 },
      histories: {
        arbitrary: fc.record({
          keys: fc.uniqueArray(fc.integer({ min: 1, max: 4 }), {
            minLength: 1,
            maxLength: 4,
          }),
          repeats: fc.integer({ min: 1, max: 4 }),
          fresh: fc.boolean(),
        }),
        runs: 100,
        fixedSeeds: [20261215],
        states: [`reused covered demand Set`, `fresh equal covered demand Set`],
        constructed: [
          {
            name: `reuse covered demand`,
            enters: [`reused covered demand Set`],
            build: (base) => ({ ...base, fresh: false }),
          },
          {
            name: `reallocate equal covered demand`,
            enters: [`fresh equal covered demand Set`],
            build: (base) => ({ ...base, fresh: true }),
          },
        ],
      },
      // Numeric keys have no value-identity ambiguity. Sorting only the keys
      // within one request leaves duplicate or extra requests observable.
      model: ({ keys }) => ({
        requests: [[...keys].sort((left, right) => left - right)],
        error: null,
      }),
      driver: async ({ keys, repeats, fresh }, observe) => {
        requests = []
        const subscription = comments.subscribeChanges(() => {}, {
          includeInitialState: false,
        })
        const controller = new SubsetDemandController()
        const plan: LazyDemandPlan = {
          id: `unchanged-demand`,
          path: [`postId`],
          collectionId: comments.id,
          initialKeys: new Set(),
          SubsetDemandController,
        }
        const result = await retainOracleCleanupObservation<{
          requests: Array<Array<number>>
          error: string | null
          cleanupErrors?: ReadonlyArray<string>
        }>(() => {
          let error: string | null = null
          try {
            const demand = new Set(keys)
            controller.setDemand(subscription, plan, demand)
            for (let index = 0; index < repeats; index++)
              controller.setDemand(
                subscription,
                plan,
                fresh ? new Set(keys) : demand,
              )
          } catch (failure) {
            rethrowOracleFailure(failure)
            error = failure instanceof Error ? failure.message : String(failure)
          }
          if (error === null)
            observe(
              `reach`,
              fresh
                ? `fresh equal covered demand Set`
                : `reused covered demand Set`,
            )
          return Promise.resolve({
            requests: requests.map((request) => [...request]),
            error,
          })
        }, [() => controller.clear(), () => subscription.unsubscribe()])
        const { cleanupErrors, ...observation } = result
        observe(`covered demand`, observation)
        if (cleanupErrors?.length) observe(`cleanup diagnostics`, cleanupErrors)
      },
      check: (_plan, trace, expected) =>
        checkTemporalObservation(
          trace,
          `covered demand`,
          `covered demand`,
          expected,
        ),
      calibrations: [
        {
          name: `a repeated demand reacquires covered keys`,
          history: { constructed: `reuse covered demand` },
          law: `covered demand`,
          corrupt: (trace) =>
            trace.map((entry) =>
              entry.checkpoint === `covered demand`
                ? {
                    ...entry,
                    value: { requests: [[1], [1]], error: null },
                  }
                : entry,
            ),
        },
      ],
    })
  })

  describe(`compiled covered demand work`, () => {
    type Parent = { id: number; version: number }
    type Consumer = `collection` | `effect`
    type Fixture = {
      requests: Array<Array<number>>
      initialCoverage: Array<number>
      writeVersion: (version: number) => void
      snapshot: () => Array<Array<number>>
      sourceKeys: () => Array<string | number>
      sourceVersions: () => Array<number>
    }
    const fixtures = new Map<string, Fixture>()
    const cleanups: Array<() => unknown> = []

    // Starting a source or query reads lifecycle clocks. Retain ready public
    // receivers outside the work window. Every history then resets all parent
    // versions to zero and finishes nonzero, so the reset always changes data.
    // No graph, controller or callback Set is supplied by the fixture.
    beforeAll(async () => {
      for (const consumer of [`collection`, `effect`] as const) {
        for (let width = 1; width <= 4; width++) {
          const ids = Array.from({ length: width }, (_, index) => index + 1)
          const requests: Array<Array<number>> = []
          let writeVersion: (version: number) => void = (_version) => {
            throw new Error(`parent source has not started`)
          }
          const parents = createCollection<Parent>({
            id: nextCollectionId(`compiled-covered-parents`),
            getKey: (row) => row.id,
            startSync: true,
            sync: {
              sync: ({ begin, write, commit, markReady }) => {
                begin()
                for (const id of ids)
                  write({ type: `insert`, value: { id, version: 1 } })
                commit()
                markReady()
                writeVersion = (version) => {
                  begin()
                  for (const id of ids)
                    write({ type: `update`, value: { id, version } })
                  commit()
                }
              },
            },
          })
          cleanups.unshift(() => parents.cleanup())
          const children = createCollection<{ id: number; parentId: number }>({
            id: nextCollectionId(`compiled-covered-children`),
            getKey: (row) => row.id,
            startSync: true,
            syncMode: `on-demand`,
            autoIndex: `eager`,
            defaultIndexType: BasicIndex,
            sync: {
              sync: ({ markReady }) => {
                markReady()
                return {
                  loadSubset: (options) => {
                    requests.push(correlationKeys([options], `parentId`))
                    return true
                  },
                }
              },
            },
          })
          cleanups.unshift(() => children.cleanup())
          children.createIndex((row) => row.parentId)
          const query = (q: InitialQueryBuilder) =>
            q
              .from({ parent: parents })
              .leftJoin({ child: children }, ({ parent, child }) =>
                eq(parent.id, child.parentId),
              )
              .select(({ parent }) => ({
                id: parent.id,
                version: parent.version,
              }))
          let snapshot: () => Array<Array<number>>
          if (consumer === `collection`) {
            const live = createLiveQueryCollection(query)
            cleanups.unshift(() => live.cleanup())
            await live.preload()
            snapshot = () =>
              [...live.values()]
                .map(({ id, version }): [number, number] => [id, version])
                .sort(([left], [right]) => left - right)
          } else {
            const published = new Map<number, number>()
            const effect = createEffect<Parent>({
              query,
              onBatch: (events) => {
                for (const event of events) {
                  if (event.type === `exit`) published.delete(event.value.id)
                  else published.set(event.value.id, event.value.version)
                }
              },
            })
            cleanups.unshift(() => effect.dispose())
            await flushPromises()
            snapshot = () =>
              [...published].sort(([left], [right]) => left - right)
          }
          fixtures.set(`${consumer}:${width}`, {
            requests,
            initialCoverage: [...new Set(requests.flat())].sort(
              (a, b) => a - b,
            ),
            writeVersion: (version) => writeVersion(version),
            snapshot,
            sourceKeys: () => [...parents.keys()].sort(),
            sourceVersions: () =>
              [...parents.values()].map((row) => row.version),
          })
        }
      }
    })
    afterAll(() => withOracleCleanup(() => undefined, cleanups))

    // Architecture laws 9/10 preserve parent projections and covered demand.
    // The pure model knows only the authored row IDs and version sequence.
    // The real receivers record public Collection rows or accumulated Effect
    // events, plus every adapter call. No Set identity is an observation.
    oracleProperty({
      id: `includes-temporal.compiled-covered-demand-work`,
      law: {
        statement: `Non-join parent updates publish their current projection without reacquiring successfully covered lazy demand through Collection and Effect consumers.`,
        authority: temporalAuthority,
        limits: `Prestarted compiled left joins, 1..4 parent keys, 1..4 version updates, empty indexed child and literal-true acquisition. No failed, replayed, asynchronous or real-provider acquisition.`,
      },
      owns: [
        `src/query/live/collection-config-builder.ts`,
        `src/query/effect.ts`,
        `src/query/compiler/joins.ts`,
        `src/query/live/subset-demand-controller.ts`,
      ],
      work: { ratio: 1 },
      histories: {
        arbitrary: fc.record({
          consumer: fc.constantFrom<Consumer>(`collection`, `effect`),
          width: fc.integer({ min: 1, max: 4 }),
          repeats: fc.integer({ min: 1, max: 4 }),
        }),
        runs: 100,
        fixedSeeds: [20261215],
        states: [
          `collection same-key source batch`,
          `effect same-key source batch`,
        ],
        constructed: [
          {
            name: `Collection non-join updates`,
            enters: [`collection same-key source batch`],
            build: (base) => ({ ...base, consumer: `collection` as const }),
          },
          {
            name: `Effect non-join updates`,
            enters: [`effect same-key source batch`],
            build: (base) => ({ ...base, consumer: `effect` as const }),
          },
        ],
      },
      model: ({ width, repeats }) => {
        const ids = Array.from({ length: width }, (_, index) => index + 1)
        return {
          initialCoverage: ids,
          cuts: Array.from({ length: repeats + 1 }, (_, version) =>
            ids.map((id) => [id, version]),
          ),
          sourceKeys: ids,
          requests: [],
          error: null,
        }
      },
      driver: async ({ consumer, width, repeats }, observe) => {
        const fixture = fixtures.get(`${consumer}:${width}`)!
        fixture.requests.length = 0
        const beforeKeys = fixture.sourceKeys()
        const cuts: Array<Array<Array<number>>> = []
        let error: string | null = null
        let completed = false
        const result = await retainOracleCleanupObservation<{
          initialCoverage: Array<number>
          cuts: Array<Array<Array<number>>>
          sourceKeys: Array<string | number>
          requests: Array<Array<number>>
          error: string | null
          cleanupErrors?: ReadonlyArray<string>
        }>(async () => {
          try {
            for (let version = 0; version <= repeats; version++) {
              fixture.writeVersion(version)
              cuts.push(fixture.snapshot())
            }
            const afterKeys = fixture.sourceKeys()
            completed =
              afterKeys.length === width &&
              afterKeys.every((key, index) => key === beforeKeys[index]) &&
              fixture.sourceVersions().every((version) => version === repeats)
          } catch (failure) {
            rethrowOracleFailure(failure)
            error = failure instanceof Error ? failure.message : String(failure)
          }
          if (completed) observe(`reach`, `${consumer} same-key source batch`)
          return {
            initialCoverage: fixture.initialCoverage,
            cuts,
            sourceKeys: fixture.sourceKeys(),
            requests: fixture.requests.map((request) => [...request]),
            error,
          }
        }, [
          () => {
            // A failed history can stop at version zero. Restore a distinct
            // source value before shrinking or replay, so its next reset is a
            // real batch. Healthy histories already finish nonzero.
            if (!completed) fixture.writeVersion(-1)
          },
        ])
        const { cleanupErrors, ...observation } = result
        observe(`compiled covered demand`, observation)
        if (cleanupErrors?.length) observe(`cleanup diagnostics`, cleanupErrors)
      },
      check: (_plan, trace, expected) =>
        checkTemporalObservation(
          trace,
          `compiled covered demand`,
          `compiled covered demand`,
          expected,
        ),
      calibrations: [
        {
          name: `a compiled update reacquires covered keys`,
          history: { constructed: `Collection non-join updates` },
          law: `compiled covered demand`,
          corrupt: (trace) =>
            trace.map((entry) =>
              entry.checkpoint === `compiled covered demand`
                ? {
                    ...entry,
                    value: { ...(entry.value as object), requests: [[1]] },
                  }
                : entry,
            ),
        },
        {
          name: `an Effect loses its parent projection`,
          history: { constructed: `Effect non-join updates` },
          law: `compiled covered demand`,
          corrupt: (trace) =>
            trace.map((entry) =>
              entry.checkpoint === `compiled covered demand`
                ? { ...entry, value: { ...(entry.value as object), cuts: [] } }
                : entry,
            ),
        },
      ],
    })
  })

  // Grammar: one route is retired and reactivated, leaving one obsolete and
  // one current acquisition. The scheduler permutes their two completions.
  // Retire, reactivate, and completion order each distinguish the stale-demand
  // law; fixed orders below reconstruct both schedules. The two-task bound
  // excludes a third incarnation. A canceled source write is forbidden by the
  // fixture's signal guard, not treated as a valid completion.
  oracleProperty({
    id: `includes-temporal.demand-scheduling`,
    law: {
      statement: demandSchedulingLaw,
      authority: temporalAuthority,
      limits: `One retired and one reactivated route: one obsolete and one current acquisition, with the scheduler permuting their two completions.`,
    },
    owns: [
      `src/collection/index.ts#createCollection`,
      `src/indexes/basic-index.ts`,
      `src/query/effect.ts#createEffect`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
      `src/query/live/subset-demand-controller.ts`,
      `src/query/query-once.ts#queryOnce`,
    ],
    histories: { arbitrary: fc.scheduler(), runs: 20, fixedSeeds: [1_658_301] },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(demandSchedulingLaw, plan, observe, () =>
        expectScheduledAcquisitionsRespectCurrentDemand(
          fc.cloneIfNeeded(plan.history),
        ),
      ),
    check: forwardAssertionJudgment,
  })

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

  oracleProperty({
    id: `includes-temporal.release-reentry`,
    law: {
      statement: releaseReentryLaw,
      authority: temporalAuthority,
      limits: `1..5 distinct integer keys in [-3, 3], acquired, retired through a failed adapter unload, then reacquired unchanged.`,
    },
    owns: [
      `src/collection/index.ts#createCollection`,
      `src/indexes/basic-index.ts`,
      `src/query/effect.ts#createEffect`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
      `src/query/live/subset-demand-controller.ts`,
      `src/query/query-once.ts#queryOnce`,
    ],
    histories: { arbitrary: releaseKeys, runs: 20, fixedSeeds: [1_658_302] },
    resolve: (keys) => ({ keys }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(releaseReentryLaw, plan, observe, () =>
        expectDemandReactivationRetriesAfterReleaseFailure(plan.keys),
      ),
    check: forwardAssertionJudgment,
  })

  // The churn law's retention half, at the moment the replacement rejects
  // inside an open truncate replay. The replay's verdict, not the failed
  // replacement, decides the superseded segments: their replay acquisitions
  // stay live and installed until the verdict, the failed replacement stays
  // held for the retry, and a later demand asks for the same union again and
  // retires the superseded coverage only after the retried union applies.
  // The model below reads the history's keys and the law; it never reads the
  // controller's segment bookkeeping. The fixed history's `rejected union
  // during an open truncate replay` cell reconstructs issue #2593's schedule.
  // Limit: the truncate form of the barrier stands for the reload form, which
  // shares `pendingTruncateReplacement`; the source-health churn and retry
  // grammars exercise reload churn at the live-query boundary. The witness
  // observes adapter requests, unloads, and acquisition-signal aborts, not
  // controller segments; it does not check rows or publication.
  oracleProperty({
    id: `includes-temporal.replay-replacement-retention`,
    law: {
      statement: `A churn replacement that rejects while a truncate replay is open retires no established acquisition: the superseded segment's replay lease stays live and installed through the replay's verdict, and a later demand retries the same union and retires that coverage only after the retried union applies.`,
      authority: `packages/db/src/query/live/ARCHITECTURE.md demand plane ("A failed or obsolete replacement cannot retire established coverage, and a retry requests the same union again") and normative law 10 ("A fragmented churn replacement retires prior coverage only after its union applies; failure preserves it"), stated at the start of this owner.`,
      limits: `Two established single-key segments {1} and {2}, a truncate replay held open by deferred adapter loads, the contraction {1,2} to {2,3}, one rejected union, and a same-union retry. The truncate replay stands for the reload replay, which shares the barrier promise. No rows, publication, or provider scheduling claim.`,
    },
    owns: [
      `src/query/live/subset-demand-controller.ts`,
      `src/collection/subscription.ts`,
    ],
    histories: [
      {
        name: `rejected union during an open truncate replay retains coverage`,
        established: [1, 2],
        retire: 1,
        growth: 3,
      },
    ],
    label: ({ name }) => name,
    resolve: (history) => ({ ...history }),
    // The lawful trace from the history's keys and the churn law: growth
    // loads each established key alone, the replay's handoff re-acquires and
    // releases each one, the churn asks for the one current union, the
    // rejected union retires nothing it superseded, and the retry asks for
    // the same union and retires the failed replacement's dead lease with
    // the change and the superseded segment only after the retried union
    // applies.
    model: ({ established, retire, growth }) => {
      const kept = established.filter((key) => key !== retire)
      const union = [...kept, growth]
      return {
        requests: [
          ...established.map((key) => [key]),
          ...established.map((key) => [key]),
          union,
          union,
        ],
        unloads: [...established.map((key) => [key]), [retire], union, kept],
        retiredReplayLoadAbortedAtContraction: true,
        supersededReplayLoadAborted: {
          afterRejection: false,
          afterVerdict: false,
          atRetryStart: false,
          afterRetryApplies: true,
        },
        unloadsAtRetryStart: [
          ...established.map((key) => [key]),
          [retire],
          union,
        ],
      }
    },
    driver: async (plan, observe) => {
      const { cleanupErrors, ...trace } =
        await driveReplayReplacementRetention(plan)
      observe(`retention trace`, trace)
      if (cleanupErrors?.length) observe(`cleanup diagnostics`, cleanupErrors)
    },
    check: (_plan, trace, expected) =>
      checkTemporalObservation(
        trace,
        `retention trace`,
        `replay replacement retention`,
        expected,
      ),
    calibrations: [
      {
        name: `a rejected replacement retires the superseded acquisition at once`,
        history: {
          enumerated: `rejected union during an open truncate replay retains coverage`,
        },
        law: `replay replacement retention`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `retention trace`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as ReplayRetentionTrace),
                    supersededReplayLoadAborted: {
                      afterRejection: true,
                      afterVerdict: true,
                      atRetryStart: true,
                      afterRetryApplies: true,
                    },
                  },
                }
              : entry,
          ),
      },
      {
        name: `a rejected replacement unloads the superseded lease before the verdict`,
        history: {
          enumerated: `rejected union during an open truncate replay retains coverage`,
        },
        law: `replay replacement retention`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `retention trace`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as ReplayRetentionTrace),
                    unloads: [[1], [2], [1], [2], [2, 3]],
                  },
                }
              : entry,
          ),
      },
      {
        name: `the retry requests only the uncovered key`,
        history: {
          enumerated: `rejected union during an open truncate replay retains coverage`,
        },
        law: `replay replacement retention`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `retention trace`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as ReplayRetentionTrace),
                    requests: [[1], [2], [1], [2], [2, 3], [3]],
                  },
                }
              : entry,
          ),
      },
      {
        name: `a retry retires the superseded acquisition at its start`,
        history: {
          enumerated: `rejected union during an open truncate replay retains coverage`,
        },
        law: `replay replacement retention`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `retention trace`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as ReplayRetentionTrace),
                    supersededReplayLoadAborted: {
                      afterRejection: false,
                      afterVerdict: false,
                      atRetryStart: true,
                      afterRetryApplies: true,
                    },
                  },
                }
              : entry,
          ),
      },
      {
        name: `a retry unloads the superseded lease at its start`,
        history: {
          enumerated: `rejected union during an open truncate replay retains coverage`,
        },
        law: `replay replacement retention`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `retention trace`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as ReplayRetentionTrace),
                    unloadsAtRetryStart: [[1], [2], [1], [2], [2, 3]],
                  },
                }
              : entry,
          ),
      },
    ],
  })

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
        authority: `The demand, cancellation, progressive timing, and source readiness contracts in packages/db/src/query/live/ARCHITECTURE.md (initial readiness, stale demand, and applied settlement laws), stated at the start of this owner.`,
        limits: `The enumerated consumer, shape, and disturbed-history cells over controlled source Collections.`,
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

  oracleProperty<Array<string>, Verdict, { bodies: Array<string> }>({
    id: `includes-temporal.partial-values`,
    law: {
      statement: partialValuesLaw,
      authority: temporalAuthority,
      limits: `One parent receiving 2..4 distinct-key children (bodies of length 0..8) while its acquisition is pending, beside an empty sibling, in the array and materialized inline forms.`,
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
      arbitrary: partialBodies,
      runs: 20,
      fixedSeeds: [1_658_303],
      states: [
        `array partial prefix pending`,
        `materialized partial prefix pending`,
      ],
      constructed: [
        {
          name: `pending partial prefix`,
          enters: [
            `array partial prefix pending`,
            `materialized partial prefix pending`,
          ],
          build: (bodies) => [...bodies],
        },
      ],
    },
    resolve: (bodies) => ({ bodies }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(partialValuesLaw, plan, observe, () =>
        expectPartialPrefixesPublished(plan.bodies, (form) =>
          observe(`reach`, `${form} partial prefix pending`),
        ),
      ),
    check: forwardAssertionJudgment,
    calibrations: (
      [`missing prefix`, `wrong child value`, `missing sibling`] as const
    ).map((fault) => ({
      name: fault,
      history: { constructed: `pending partial prefix` },
      law: partialValuesLaw,
      driver: (
        plan: { bodies: Array<string> },
        observe: (checkpoint: string, value: unknown) => void,
      ) =>
        recordAssertionJudgment(partialValuesLaw, plan, observe, () =>
          expectPartialPrefixesPublished(
            plan.bodies,
            () => {},
            (rows, count) => {
              if (count !== 1) return rows
              const bad = structuredClone(rows)
              if (fault === `missing prefix`) bad[0]!.children = []
              else if (fault === `wrong child value`)
                bad[0]!.children[0]!.body += `corrupt`
              else return bad.slice(0, 1)
              return bad
            },
          ),
        ),
    })),
  })
})

// Publishes each partial child prefix, in both inline forms, before the
// acquisition promise fulfills; see the partial-values grammar above.
async function expectPartialPrefixesPublished(
  bodies: ReadonlyArray<string>,
  pendingPrefix: (form: `array` | `materialized`) => void = () => {},
  recordRows: (
    rows: Array<{ id: number; children: Array<Comment> }>,
    count: number,
  ) => Array<{ id: number; children: Array<Comment> }> = (rows) => rows,
): Promise<void> {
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
      oracleAssertion(`partial child rows`, () =>
        expect(actual).toEqual([
          { id: 1, children: expected },
          { id: 2, children: [] },
        ]),
      )
    }
    let primaryFailure: CapturedFailure | undefined
    try {
      await acquired.promise
      await flushPromises()
      oracleAssertion(`partial child demand keys`, () =>
        expect([...requested].sort()).toEqual([1, 2]),
      )
      for (let count = 0; count <= bodies.length; count++) {
        if (count > 0) {
          const row = { id: count, postId: 1, body: bodies[count - 1]! }
          expected.push(row)
          await deliver(row)
        }
        const actual = observe()
        assertRows(recordRows(actual, count))
        if (count === 1) pendingPrefix(form)
        oracleAssertion(`partial query remains unready`, () =>
          expect(live.isReady()).toBe(false),
        )
        oracleAssertion(`partial preload remains pending`, () =>
          expect(preload.preloadSettled).toBe(false),
        )
      }
      complete()
      await finishPreload(preload)
      oracleAssertion(`complete partial acquisition readiness`, () =>
        expect(live.isReady()).toBe(true),
      )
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
}
