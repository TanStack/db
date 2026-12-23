/**
 * # Does a pooled live query hold its source as long as its Collection would?
 *
 * This oracle owns how long a pooled live query holds its source, and the
 * source ownership left after a callback or cleanup fails, checked on the
 * source's subscriber count and each view's cleanup outcome, rows and status.
 * It owns `createPooledLiveQuery`, `createLiveQueryObserver`,
 * `createLiveQueryCollection` and `createCollection`.
 *
 * ```ts
 * createPooledLiveQuery(q, { gcTime: 100 }) // → releases its source gcTime after the last subscriber leaves, as its live-query Collection does
 * createPooledLiveQuery(q, { gcTime: 0 })   // → never releases its source, and the same for gcTime Infinity
 * createPooledLiveQuery(q, { gcTime: 1 })   // → never subscribed, holds its source at least the 50 ms floor
 * view.cleanup()                            // → when it rejects, the view keeps its partition share
 * observer.subscribe(callback)              // → a throwing callback keeps no unreturned ownership, and healthy peers still see cleanup
 * ```
 *
 * Law: a pooled live query keeps its source subscribed for the same time as
 * the live-query Collection it stands in for. After the last subscriber
 * leaves, that is exactly `gcTime`; a `gcTime` of 0 or `Infinity` never
 * releases; and a query built but never subscribed waits at least the
 * Collection lifecycle's 50 ms floor. Views of one partition with different `gcTime`s release with the longest.
 * A view that subscribes again after its partition released, as a hidden
 * React Activity does, follows the source like its restarted Collection.
 * Source cleanup instead makes that partition terminal, including a released
 * partition that reattaches during cleanup. Failed or interrupted startup must
 * retain no partial source ownership.
 *
 * Each case runs the same timeline against a pooled query and a live-query
 * Collection on separate sources and compares when each source loses its
 * subscriber, allowing the one tick the Collection's cleanup queue adds.
 * Release timing is resource lifetime, not data, so the pooled
 * live query oracle does not observe it.
 */
import { afterEach, beforeEach, describe, expect, vi } from 'vitest'
import { fc } from '@fast-check/vitest'
import { createCollection } from '../../src/collection/index.js'
import { createDeferred } from '../../src/deferred.js'
import { createLiveQueryObserver } from '../../src/live-query-observer.js'
import { BaseQueryBuilder, Query } from '../../src/query/builder/index.js'
import { createLiveQueryCollection, eq } from '../../src/query/index.js'
import { createPooledLiveQuery } from '../../src/query/pooled-live-query.js'
import { CollectionHasSubscribersError } from '../../src/errors.js'
import { oracleProperty } from '../oracle-config.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../oracle-assertion-adapter.js'
import {
  captureMicrotaskErrors,
  mockSyncCollectionOptions,
  withOracleCleanup,
} from '../utils.js'
import {
  makeSource,
  query,
  releaseTime,
} from './pooled-live-query-gc-support.js'
import type { Row } from './pooled-live-query-gc-support.js'

function pooled(gcTime: number, subscribe: boolean) {
  const source = makeSource()
  const view = createPooledLiveQuery(query(source)(new Query()), { gcTime })!
  const observer = createLiveQueryObserver(view, { mode: `wholesale` })
  if (subscribe) observer.subscribe(() => {})()
  return source
}

function compiled(gcTime: number, subscribe: boolean) {
  const source = makeSource()
  const live = createLiveQueryCollection({
    query: query(source),
    startSync: true,
    gcTime,
  })
  const observer = createLiveQueryObserver(live, { mode: `wholesale` })
  if (subscribe) observer.subscribe(() => {})()
  return source
}

// Pooled and live-query Collection sources lose their last subscriber at the
// same time under the same timeline. The Collection is the differential
// reference: the pooled partition releases in its GC timer, and the Collection
// one cleanup-queue tick later.
async function expectPooledReleaseMatchesCollection(
  gcTime: number,
  subscribe: boolean,
): Promise<void> {
  const expected = await releaseTime(compiled(gcTime, subscribe), 400)
  const actual = await releaseTime(pooled(gcTime, subscribe), 400)
  if (expected === undefined)
    oracleAssertion(`expectPooledReleaseMatchesCollection comparison 1`, () =>
      expect(actual).toBeUndefined(),
    )
  // The Collection releases its source one cleanup-queue tick after
  // its GC timer fires; the partition releases in the timer itself.
  else
    oracleAssertion(`expectPooledReleaseMatchesCollection comparison 2`, () =>
      expect([expected - 1, expected]).toContain(actual),
    )
}

/**
 * Callback failure does not transfer an unreturned subscription handle or
 * remove a healthy observer's right to terminal cleanup status. These are
 * the observer subscribe/dispose ownership law and ARCHITECTURE.md's pooled
 * substitution and cleanup laws, applied to separate observers of one view.
 * Throwing the application error remains permitted; retaining ownership or
 * leaving a healthy observer ready does not.
 *
 * Both production paths use the same bounded histories and judgment. The
 * ordinary path is a compiled live-query Collection, so its source lease may
 * remain until query GC even after a failed bootstrap. The pooled path must
 * release after that same grace period. Source subscriber counts observe the
 * retained physical subscription; returned handles count logical observers.
 * No partition fields or production dispatch helpers supply expected results.
 *
 * The grammar crosses bootstrap/cleanup failure, return/throw, Error/undefined,
 * zero through three healthy peers, and failure before/after their callbacks.
 * Every source already holds one row, making granular bootstrap unavoidable.
 * Removing that row would exclude bootstrap failure. Removing the suffix-peer
 * position would hide an early throwing listener's skipped terminal delivery.
 * Zero peers is the ownership margin; one later peer reconstructs the missed
 * cleanup witness. Repeated handle release remains legal; a second source
 * cleanup before the held cleanup settles is not a separate history action.
 *
 * These are core observer receiving paths with controlled synchronous adapter
 * callbacks. They establish no framework scheduling or remote shutdown claim.
 */
type CallbackPath = `ordinary` | `pooled`
type CallbackBoundary = `bootstrap` | `cleanup`
type CallbackHistory = {
  throws: boolean
  cause: `error` | `undefined`
  peers: number
  position: `before` | `after`
  gcTime: number
}

const callbackHistory: fc.Arbitrary<CallbackHistory> = fc.record({
  throws: fc.boolean(),
  cause: fc.constantFrom(`error` as const, `undefined` as const),
  peers: fc.integer({ min: 0, max: 3 }),
  position: fc.constantFrom(`before` as const, `after` as const),
  gcTime: fc.integer({ min: 1, max: 3 }),
})

// A returned handle keeps one observer; a bootstrap throw keeps none. Cleanup
// gives every admitted observer one terminal notification regardless of which
// sibling throws. These token and per-observer judgments need no dispatch model.
function expectedCallbackHistory(
  history: CallbackHistory,
  boundary: CallbackBoundary,
) {
  return {
    returnedOwners:
      history.peers + (boundary === `bootstrap` && history.throws ? 0 : 1),
    sourceAfterRelease: 0,
    // Cleanup with dependents ends every dependent as its own cleanup does.
    terminalStatus: `cleaned-up`,
    terminalNotifications: 1,
  } as const
}

async function checkCallbackHistory(
  path: CallbackPath,
  boundary: CallbackBoundary,
  history: CallbackHistory,
  reach: { reach: (state: string) => void },
): Promise<void> {
  const expected = expectedCallbackHistory(history, boundary)
  const gate = createDeferred<void>()
  const failure =
    history.cause === `error` ? new Error(`observer callback`) : undefined
  const uncaught = captureMicrotaskErrors()
  const source = createCollection<Row>({
    getKey: (row) => row.id,
    gcTime: 0,
    sync: {
      sync: ({ begin, write, commit, markReady }) => {
        begin()
        write({ type: `insert`, value: { id: `a`, g: `x` } })
        commit()
        markReady()
        return { cleanup: () => gate.promise }
      },
    },
  })
  source.startSyncImmediate()
  const builder = new Query().from({ r: source }).where(({ r }) => eq(r.g, `x`))
  if (!(builder instanceof BaseQueryBuilder)) throw new Error(`not a builder`)
  const view =
    path === `pooled`
      ? createPooledLiveQuery(builder, { gcTime: history.gcTime })!
      : createLiveQueryCollection({
          query: builder,
          startSync: true,
          gcTime: history.gcTime,
        })
  type Observer = ReturnType<typeof createLiveQueryObserver>
  const observers: Array<Observer> = []
  const stops: Array<() => void> = []
  const peerStops: Array<() => void> = []
  const notifications: Array<number> = []
  let cleanupStarted = false
  let cleanupSettlement: Promise<{ threw: boolean; error: unknown }> | undefined
  let failed: { threw: boolean; error?: unknown } = { threw: false }
  const subscribe = (isFailure: boolean) => {
    const index = observers.length
    const observer = createLiveQueryObserver(view, {
      mode: boundary === `bootstrap` ? `granular` : `wholesale`,
    })
    observers.push(observer)
    notifications.push(0)
    try {
      const stop = observer.subscribe(() => {
        notifications[index] = notifications[index]! + 1
        if (
          isFailure &&
          history.throws &&
          (boundary === `bootstrap` || cleanupStarted)
        )
          throw failure
      })
      stops.push(stop)
      if (!isFailure) peerStops.push(stop)
    } catch (error) {
      failed = { threw: true, error }
    }
    // Prime the public snapshot before cleanup; a missed notify must not be
    // repaired by the first read accidentally observing the source's status.
    oracleAssertion(`checkCallbackHistory comparison 3`, () =>
      expect(observer.getSnapshot().status).toBe(`ready`),
    )
  }

  await withOracleCleanup(async () => {
    reach.reach(path)
    reach.reach(history.throws ? `throw` : `return`)
    reach.reach(history.peers ? `healthy-peer` : `no-peer`)
    if (history.cause === `undefined`) reach.reach(`undefined-cause`)
    if (history.position === `before`) subscribe(true)
    for (let peer = 0; peer < history.peers; peer++) subscribe(false)
    if (history.position === `after`) subscribe(true)
    if (history.throws && history.peers > 0)
      reach.reach(`throw-${history.position}-peer`)

    // First-return cut: only successful calls return ownership handles. Source
    // acquisition has resumed on both paths and remains until query release.
    oracleAssertion(`checkCallbackHistory comparison 4`, () =>
      expect(failed.threw).toBe(boundary === `bootstrap` && history.throws),
    )
    if (failed.threw)
      oracleAssertion(`checkCallbackHistory comparison 5`, () =>
        expect(failed.error).toBe(failure),
      )
    oracleAssertion(`checkCallbackHistory comparison 6`, () =>
      expect(stops).toHaveLength(expected.returnedOwners),
    )
    oracleAssertion(`checkCallbackHistory comparison 7`, () =>
      expect(source.subscriberCount).toBe(1),
    )
    reach.reach(`first-return`)

    if (boundary === `cleanup`) {
      cleanupStarted = true
      // A plain cleanup refuses while live dependents read the source.
      cleanupSettlement = source.cleanup({ dependents: true }).then(
        () => ({ threw: false, error: undefined }),
        (error: unknown) => ({ threw: true, error }),
      )
      // Adapter cleanup is held. Every still-subscribed peer already owes its
      // terminal snapshot and callback at cleanup start, before settlement.
      oracleAssertion(`checkCallbackHistory comparison 8`, () =>
        expect(source.status).toBe(`ready`),
      )
      for (const observer of observers)
        oracleAssertion(
          `cleanup start: every admitted observer receives terminal status`,
          () =>
            expect(
              observer.getSnapshot().status,
              `cleanup start: every admitted observer receives terminal status`,
            ).toBe(expected.terminalStatus),
        )
      oracleAssertion(`checkCallbackHistory comparison 10`, () =>
        expect(notifications).toEqual(
          observers.map(() => expected.terminalNotifications),
        ),
      )
      reach.reach(`cleanup-start`)
      gate.resolve()
      const result = await cleanupSettlement
      await vi.advanceTimersByTimeAsync(1)
      for (const observer of observers)
        oracleAssertion(`checkCallbackHistory comparison 11`, () =>
          expect(observer.getSnapshot().status).toBe(expected.terminalStatus),
        )
      const reported = [
        ...uncaught.errors,
        ...(result.threw ? [result.error] : []),
      ]
      oracleAssertion(`checkCallbackHistory comparison 12`, () =>
        expect(reported).toEqual(history.throws ? [failure] : []),
      )
      reach.reach(`cleanup-settlement`)
    } else {
      // A failed bootstrap cannot poison a sibling's ownership. Release only
      // the possibly successful failure-site observer before the peer cut.
      for (const stop of stops) if (!peerStops.includes(stop)) stop()
      await vi.advanceTimersByTimeAsync(100)
      oracleAssertion(
        `bootstrap release: only surviving peers retain source ownership`,
        () =>
          expect(
            source.subscriberCount,
            `bootstrap release: only surviving peers retain source ownership`,
          ).toBe(history.peers > 0 ? 1 : 0),
      )
    }

    for (const stop of stops) stop()
    for (const observer of observers) observer.dispose()
    await vi.advanceTimersByTimeAsync(100)
    oracleAssertion(
      `final release: no failed or returned observer retains source ownership`,
      () =>
        expect(
          source.subscriberCount,
          `final release: no failed or returned observer retains source ownership`,
        ).toBe(expected.sourceAfterRelease),
    )
    reach.reach(`release`)
  }, [
    () => withOracleCleanup(() => {}, stops),
    () =>
      withOracleCleanup(
        () => {},
        observers.map((observer) => () => observer.dispose()),
      ),
    () => gate.resolve(),
    () => view.cleanup(),
    () => cleanupSettlement ?? source.cleanup(),
    () => uncaught.restore(),
  ])
}

type LateCleanupHistory = {
  throws: boolean
  cause: `error` | `undefined`
  peers: number
}
const lateCleanupHistory: fc.Arbitrary<LateCleanupHistory> = fc.record({
  throws: fc.boolean(),
  cause: fc.constantFrom(`error` as const, `undefined` as const),
  peers: fc.integer({ min: 1, max: 3 }),
})
async function runLateCleanupHistory(
  history: LateCleanupHistory,
  reached: (state: string) => void,
): Promise<void> {
  const gate = createDeferred<void>()
  const source = createCollection<Row>({
    getKey: (row) => row.id,
    gcTime: 0,
    sync: {
      sync: ({ markReady }) => {
        markReady()
        return { cleanup: () => gate.promise }
      },
    },
  })
  source.startSyncImmediate()
  let statusLeases = 0
  let statusReleases = 0
  const on = source.on.bind(source)
  source.on = (event, listener) => {
    const off = on(event, listener)
    if (event !== `status:change`) return off
    statusLeases++
    let active = true
    return () => {
      statusReleases++
      if (active) {
        active = false
        statusLeases--
        off()
      }
    }
  }
  const builder = new Query().from({ r: source }).where(({ r }) => eq(r.g, `x`))
  if (!(builder instanceof BaseQueryBuilder)) throw new Error(`not a builder`)
  const view = createPooledLiveQuery(builder, { gcTime: 1 })!
  const failure =
    history.cause === `error` ? new Error(`status listener`) : undefined
  const stops = Array.from({ length: history.peers }, () =>
    view.on(`status:change`, () => {}),
  )
  stops.push(
    view.on(`status:change`, () => {
      if (history.throws) throw failure
    }),
  )
  let subscription: ReturnType<typeof view.subscribeChanges> | undefined
  try {
    await vi.advanceTimersByTimeAsync(100)
    oracleAssertion(`runLateCleanupHistory comparison 15`, () =>
      expect(source.subscriberCount).toBe(0),
    )
    oracleAssertion(`partition released before cleanup`, () =>
      expect(statusLeases, `partition released before cleanup`).toBe(0),
    )
    const pending = source.cleanup()
    const releasesBeforeRegistration = statusReleases
    let result: { threw: boolean; error?: unknown } = { threw: false }
    try {
      subscription = view.subscribeChanges(() => {})
    } catch (error) {
      result = { threw: true, error }
    }
    reached(history.throws ? `throw` : `return`)
    if (history.cause === `undefined`) reached(`undefined-cause`)
    oracleAssertion(`runLateCleanupHistory comparison 17`, () =>
      expect(result.threw).toBe(history.throws),
    )
    if (history.throws)
      oracleAssertion(`runLateCleanupHistory comparison 18`, () =>
        expect(result.error).toBe(failure),
      )
    oracleAssertion(`failed/terminal registration owns no channel`, () =>
      expect(statusLeases, `failed/terminal registration owns no channel`).toBe(
        0,
      ),
    )
    oracleAssertion(`one late channel needs one release invocation`, () =>
      expect(
        statusReleases - releasesBeforeRegistration,
        `one late channel needs one release invocation`,
      ).toBe(1),
    )
    oracleAssertion(`runLateCleanupHistory comparison 21`, () =>
      expect(source.subscriberCount).toBe(0),
    )
    oracleAssertion(`runLateCleanupHistory comparison 22`, () =>
      expect(view.status).toBe(`crashed`),
    )
    gate.resolve()
    await pending
  } finally {
    stops.forEach((stop) => stop())
    subscription?.unsubscribe()
    gate.resolve()
    await source.cleanup()
  }
}

describe(`pooled live query gcTime`, () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  for (const boundary of [`bootstrap`, `cleanup`] as const) {
    const property =
      boundary === `bootstrap`
        ? `pooled-live-query.bootstrap-ownership`
        : `pooled-live-query.cleanup-peers`
    const common = [
      `ordinary`,
      `pooled`,
      `first-return`,
      `release`,
      ...(boundary === `cleanup`
        ? [`cleanup-start`, `cleanup-settlement`]
        : []),
    ]
    const states = [
      ...common,
      `return`,
      `throw`,
      `healthy-peer`,
      `no-peer`,
      `throw-before-peer`,
      `throw-after-peer`,
      `undefined-cause`,
    ]
    oracleProperty({
      id: property,
      law: {
        statement: `Observer callback failure transfers no unreturned ownership and preserves every healthy peer's terminal cleanup notification.`,
        authority: `The observer ownership and ARCHITECTURE.md pooled substitution/cleanup laws stated above.`,
        limits: `The unchanged bounded synchronous core bootstrap/cleanup callback grammar on ordinary and pooled receiving paths.`,
      },
      owns: [
        'src/collection/index.ts#createCollection',
        'src/live-query-observer.ts#createLiveQueryObserver',
        'src/query/live-query-collection.ts#createLiveQueryCollection',
        'src/query/pooled-live-query.ts#createPooledLiveQuery',
      ],
      histories: {
        arbitrary: callbackHistory,
        runs: 80,
        fixedSeeds: [2229],
        states,
        constructed: [
          {
            name: `returned observer without peers`,
            enters: [...common, `return`, `no-peer`],
            build: (generated) => ({ ...generated, throws: false, peers: 0 }),
          },
          ...([`before`, `after`] as const).map((position) => ({
            name: `throw ${position} healthy peers`,
            enters: [
              ...common,
              `throw`,
              `healthy-peer`,
              `throw-${position}-peer`,
              `undefined-cause`,
            ],
            build: (generated: CallbackHistory): CallbackHistory => ({
              ...generated,
              throws: true,
              peers: Math.max(1, generated.peers),
              position,
              cause: `undefined`,
            }),
          })),
        ],
      },
      resolve: (history) => ({ history }),
      model: recordedAssertionJudgment,
      driver: (plan: { history: CallbackHistory }, observe) =>
        recordAssertionJudgment(property, plan, observe, async () => {
          for (const path of [`ordinary`, `pooled`] as const)
            await checkCallbackHistory(path, boundary, plan.history, {
              reach: (state) => observe(`reach`, state),
            })
        }),
      check: forwardAssertionJudgment,
    })
  }

  /**
   * Late cleanup notification can invoke application status listeners before
   * registration returns. A throw is still fail-fast, but it cannot retain a
   * source status lease. This extends failed-construction ownership to the
   * real synchronous callback boundary, with returned and thrown neighbors.
   * Releasing the partition before cleanup is essential: a retained partition
   * receives cleanup at its original registration, not during registration.
   */
  oracleProperty({
    id: `pooled-live-query.late-cleanup`,
    law: {
      statement: `Late cleanup notification during registration releases its source status channel whether the application callback returns or throws.`,
      authority: `The failed-construction ownership and synchronous late cleanup callback contract stated above.`,
      limits: `The unchanged bounded pooled core registration grammar after partition release with controlled adapter cleanup.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/live-query-observer.ts#createLiveQueryObserver',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/pooled-live-query.ts#createPooledLiveQuery',
    ],
    histories: {
      arbitrary: lateCleanupHistory,
      runs: 40,
      fixedSeeds: [2229],
      states: [`return`, `throw`, `undefined-cause`],
      constructed: [
        {
          name: `returned registration`,
          enters: [`return`],
          build: (generated) => ({ ...generated, throws: false }),
        },
        {
          name: `undefined callback failure`,
          enters: [`throw`, `undefined-cause`],
          build: (generated): LateCleanupHistory => ({
            ...generated,
            throws: true,
            cause: `undefined`,
          }),
        },
      ],
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan: { history: LateCleanupHistory }, observe) =>
      recordAssertionJudgment(`late cleanup ownership`, plan, observe, () =>
        runLateCleanupHistory(plan.history, (state) => observe(`reach`, state)),
      ),
    check: forwardAssertionJudgment,
  })

  // Every release-timing cell: four gcTimes, with and without a subscriber.
  oracleProperty({
    id: `pooled-live-query.release-timing`,
    law: {
      statement: `A pooled live query releases its source when the equivalent live-query Collection does, allowing the one tick the Collection's cleanup queue adds.`,
      authority: `ARCHITECTURE.md, Pooled live queries, and the gcTime contract stated above.`,
      limits: `Four gcTimes (1, 100, 0, and Infinity), each with and without a subscriber, on a synchronous source.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/live-query-observer.ts#createLiveQueryObserver',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/pooled-live-query.ts#createPooledLiveQuery',
    ],
    histories: [1, 100, 0, Number.POSITIVE_INFINITY].flatMap((gcTime) =>
      [true, false].map((subscribe) => ({ gcTime, subscribe })),
    ),
    label: ({ gcTime, subscribe }) =>
      `matches a live-query Collection for gcTime ${gcTime}${subscribe ? `` : ` without a subscriber`}`,
    resolve: (cell) => ({ cell }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`pooled release timing`, plan, observe, () =>
        expectPooledReleaseMatchesCollection(
          plan.cell.gcTime,
          plan.cell.subscribe,
        ),
      ),
    check: forwardAssertionJudgment,
  })
})

/**
 * # A rejected view cleanup changes nothing
 *
 * Law (ARCHITECTURE.md law 14 and its pooled-live-query section): public
 * cleanup rejects while a live query reads the Collection, and a rejected
 * cleanup changes nothing; `{ dependents: true }` ends those readers first. A
 * pooled live query must behave as the live-query Collection it stands in for,
 * so a view whose cleanup rejected is still a view of its partition: a
 * sibling's cleanup cannot release the partition under it, and once its
 * reader ends, a retried cleanup releases its share like any other.
 *
 * Model: a cleanup rejects with `CollectionHasSubscribersError` exactly when a
 * live query with a subscriber reads the view and the call does not pass
 * `dependents`. A view whose own cleanup fulfilled shows `cleaned-up` with no
 * rows, as every Collection does once cleanup discards its state (law 14,
 * maintainer decision). Rows, status, and source ownership come from a second
 * formulation: the same timeline run against live-query Collections on a
 * separate source (the ordinary path).
 *
 * History grammar: two or three views of one partition (`eq(r.g, x | y)`, same
 * fields, so one partition), each optionally observed by a wholesale
 * subscriber and optionally read by a downstream live query with a
 * subscriber. Steps clean up a view, with or without `dependents`, or end a
 * view's reader (unsubscribe it and clean it up). A view's observer leaves
 * just before its cleanup, as a framework adapter's unmount does. After the
 * steps, every reader and observer ends and every view is cleaned up again.
 *
 * Production driver: `createPooledLiveQuery` views read through
 * `createLiveQueryObserver`, as the framework adapters do; a reader is a
 * `createLiveQueryCollection` over the view's public Collection.
 *
 * Refinement check, after every step: each cleanup's outcome equals the
 * model's and the ordinary path's, and a detached wholesale observer of
 * every view shows the ordinary Collection's rows and status. After the final
 * cleanup and the longest `gcTime`, both sources have no subscriber. Source
 * ownership between steps is not compared: a partition keeps its source for
 * its built siblings' grace period, which a deferring live-query Collection
 * does not need (the release-timing histories above own that).
 *
 * Calibration: a view that gives up its partition share when its cleanup
 * rejects lets a sibling's cleanup release the partition, which empties the
 * rejected view's rows before the ordinary Collection's. A view that keeps
 * its source's status or its group's rows after its own cleanup fails the
 * model check at the next checkpoint.
 *
 * Limits: one partition and synchronous sources; the reader is a live query
 * over the view, not an Effect; framework unmount schedules are owned by the
 * adapter conformance suites.
 */
type CleanupView = { g: `x` | `y`; observed: boolean; reader: boolean }
type CleanupStep =
  | { kind: `cleanup`; view: number; dependents: boolean }
  | { kind: `end-reader`; view: number }
type CleanupHistory = { views: Array<CleanupView>; steps: Array<CleanupStep> }

const cleanupHistory: fc.Arbitrary<CleanupHistory> = fc.record({
  views: fc.array(
    fc.record({
      g: fc.constantFrom(`x` as const, `y` as const),
      observed: fc.boolean(),
      reader: fc.boolean(),
    }),
    { minLength: 2, maxLength: 3 },
  ),
  steps: fc.array(
    fc.oneof(
      {
        weight: 3,
        arbitrary: fc.record({
          kind: fc.constant(`cleanup` as const),
          view: fc.nat({ max: 2 }),
          dependents: fc.boolean(),
        }),
      },
      fc.record({
        kind: fc.constant(`end-reader` as const),
        view: fc.nat({ max: 2 }),
      }),
    ),
    { maxLength: 6 },
  ),
})

const cleanupReachStates = [
  // A cleanup rejected, and a sibling's cleanup then fulfilled while the
  // rejected view was neither cleaned up nor observed.
  `sibling cleaned up beside a rejected view`,
  // A cleanup that rejected earlier fulfilled once the view's reader ended.
  `retried cleanup after the reader ended`,
] as const

let serial = 0

type CleanupPath = `pooled` | `ordinary`
type CleanupTrace = Array<string>

async function runCleanupHistory(
  path: CleanupPath,
  history: CleanupHistory,
  reach?: { reach: (state: (typeof cleanupReachStates)[number]) => void },
): Promise<CleanupTrace> {
  const trace: CleanupTrace = []
  const source = createCollection(
    mockSyncCollectionOptions<Row>({
      id: `pooled-gc-cleanup-${path}-${serial++}`,
      getKey: (row) => row.id,
      initialData: [
        { id: `a`, g: `x` },
        { id: `b`, g: `y` },
        { id: `c`, g: `x` },
      ],
    }),
  )
  await source.stateWhenReady()
  type Entry = {
    view: any
    detached: ReturnType<typeof createLiveQueryObserver>
    stopObserver?: () => void
    reader?: { collection: any; stop: () => void }
    cleaned: boolean
    rejected: boolean
  }
  const entries: Array<Entry> = history.views.map(({ g, observed }) => {
    const builder = new Query().from({ r: source }).where(({ r }) => eq(r.g, g))
    const view =
      path === `pooled`
        ? createPooledLiveQuery(builder as any, { gcTime: 100 })!
        : createLiveQueryCollection({
            query: builder,
            startSync: true,
            gcTime: 100,
          })
    const entry: Entry = {
      view,
      detached: createLiveQueryObserver(view, { mode: `wholesale` }),
      cleaned: false,
      rejected: false,
    }
    if (observed)
      entry.stopObserver = createLiveQueryObserver(view, {
        mode: `wholesale`,
      }).subscribe(() => {})
    return entry
  })
  const publicCollection = (entry: Entry) =>
    path === `pooled` ? entry.view.publicCollection : entry.view
  history.views.forEach(({ reader }, index) => {
    if (!reader) return
    const collection = createLiveQueryCollection({
      query: (q) => q.from({ v: publicCollection(entries[index]!) }),
      startSync: true,
    })
    const subscription = collection.subscribeChanges(() => {})
    entries[index]!.reader = {
      collection,
      stop: () => subscription.unsubscribe(),
    }
  })
  await vi.advanceTimersByTimeAsync(0)
  const observe = (label: string) => {
    entries.forEach((entry, index) => {
      const snapshot = entry.detached.getSnapshot()
      const shown = `${snapshot.status} [${(snapshot.data as Array<Row>)
        .map((row) => row.id)
        .join(`,`)}]`
      // Model: cleanup discards a Collection's state, so a view whose own
      // cleanup fulfilled shows `cleaned-up` with no rows (law 14,
      // maintainer decision).
      if (entry.cleaned)
        oracleAssertion(`${label} view ${index}: own cleanup`, () =>
          expect(shown, `${label} view ${index}: own cleanup`).toBe(
            `cleaned-up []`,
          ),
        )
      trace.push(`${label} view ${index}: ${shown}`)
    })
  }
  const endReader = async (entry: Entry) => {
    if (!entry.reader) return
    entry.reader.stop()
    await entry.reader.collection.cleanup()
    entry.reader = undefined
  }
  const cleanup = async (index: number, dependents: boolean) => {
    const entry = entries[index]!
    // Model: a live query with a subscriber reads the view, and the call
    // does not end it first.
    const rejects = !entry.cleaned && !!entry.reader && !dependents
    // As a framework adapter unmounts: its observer leaves, then it cleans up.
    entry.stopObserver?.()
    entry.stopObserver = undefined
    const outcome = await entry.view
      .cleanup(dependents ? { dependents: true } : undefined)
      .then(
        () => `fulfilled`,
        (error: unknown) =>
          error instanceof CollectionHasSubscribersError
            ? `rejected: a live query reads it`
            : `rejected: ${String(error)}`,
      )
    oracleAssertion(`cleanup of view ${index}: model`, () =>
      expect(outcome, `cleanup of view ${index}: model`).toBe(
        rejects ? `rejected: a live query reads it` : `fulfilled`,
      ),
    )
    trace.push(`cleanup view ${index}: ${outcome}`)
    if (outcome !== `fulfilled`) {
      entry.rejected = true
      return
    }
    if (dependents) entry.reader = undefined
    if (entry.rejected) reach?.reach(`retried cleanup after the reader ended`)
    if (
      entries.some(
        (other) =>
          other !== entry &&
          other.rejected &&
          !other.cleaned &&
          !other.stopObserver,
      )
    )
      reach?.reach(`sibling cleaned up beside a rejected view`)
    entry.cleaned = true
  }

  await withOracleCleanup(async () => {
    observe(`start`)
    for (const [n, step] of history.steps.entries()) {
      const entry = entries[step.view]
      if (!entry) continue
      if (step.kind === `end-reader`) await endReader(entry)
      else await cleanup(step.view, step.dependents)
      await vi.advanceTimersByTimeAsync(0)
      observe(`step ${n} ${step.kind} ${step.view}`)
    }
    for (const entry of entries) {
      await endReader(entry)
      entry.stopObserver?.()
      entry.stopObserver = undefined
    }
    for (const index of entries.keys()) await cleanup(index, false)
    await vi.advanceTimersByTimeAsync(200)
    trace.push(`released: ${source.subscriberCount === 0}`)
  }, [
    ...entries.map((entry) => () => entry.reader?.stop()),
    ...entries.map((entry) => () => entry.stopObserver?.()),
    ...entries.map((entry) => () => entry.detached.dispose()),
    () => source.cleanup({ dependents: true }),
  ])
  return trace
}

/**
 * The differential check: a pooled view's cleanup trace equals the trace of
 * an ordinary live-query Collection that runs the same history.
 */
async function expectPooledCleanupMatchesOrdinary(
  history: CleanupHistory,
  reach?: Parameters<typeof runCleanupHistory>[2],
): Promise<void> {
  const pooledTrace = await runCleanupHistory(`pooled`, history, reach)
  const ordinaryTrace = await runCleanupHistory(`ordinary`, history)
  oracleAssertion(`expectPooledCleanupMatchesOrdinary comparison 25`, () =>
    expect(pooledTrace).toEqual(ordinaryTrace),
  )
}

describe(`pooled live query cleanup admission`, () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  const property = `pooled-live-query.cleanup-admission`
  // A view read by a subscribed live query is cleaned up and rejects, then
  // its unobserved sibling is cleaned up; the reader ends and the view's
  // cleanup is retried.
  const fixedHistory: CleanupHistory = {
    views: [
      { g: `x`, observed: false, reader: true },
      { g: `y`, observed: false, reader: false },
    ],
    steps: [
      { kind: `cleanup`, view: 0, dependents: false },
      { kind: `cleanup`, view: 1, dependents: false },
      { kind: `end-reader`, view: 0 },
      { kind: `cleanup`, view: 0, dependents: false },
    ],
  }
  oracleProperty({
    id: property,
    law: {
      statement: `Rejected cleanup preserves a pooled view and its partition share; ending its reader permits cleanup, as for the equivalent ordinary Collection.`,
      authority: `ARCHITECTURE.md law 14 and Pooled live queries, stated above.`,
      limits: `The unchanged two/three-view, six-step synchronous core grammar with live-query readers and no framework schedules.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/live-query-observer.ts#createLiveQueryObserver',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/pooled-live-query.ts#createPooledLiveQuery',
    ],
    histories: {
      arbitrary: cleanupHistory,
      runs: 80,
      fixedSeeds: [2168],
      states: cleanupReachStates,
      fixed: [
        {
          name: `keeps a view whose cleanup rejected in its partition`,
          history: fixedHistory,
        },
      ],
      constructed: [
        {
          name: `rejected view survives sibling cleanup and is retried`,
          enters: cleanupReachStates,
          build: (generated): CleanupHistory => ({
            views: [
              { ...generated.views[0]!, reader: true, observed: false },
              { ...generated.views[1]!, reader: false, observed: false },
              ...generated.views.slice(2),
            ],
            steps: [...fixedHistory.steps, ...generated.steps.slice(0, 2)],
          }),
        },
      ],
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan: { history: CleanupHistory }, observe) =>
      recordAssertionJudgment(property, plan, observe, () =>
        expectPooledCleanupMatchesOrdinary(plan.history, {
          reach: (state) => observe(`reach`, state),
        }),
      ),
    check: forwardAssertionJudgment,
  })
})
