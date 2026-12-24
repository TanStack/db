/**
 * This oracle owns how a live-query observer delivers publications to its
 * listeners and owns its subscription channels, checked on each listener's
 * calls, raw batches and rows, the observer's snapshots, and its channel count
 * after every command. It owns `src/live-query-observer.ts`.
 *
 * ```ts
 * observer.subscribe(listener)  // → each publication reaches the listeners eligible when it starts, in subscription order; a nested one follows it
 *                               // → owns no channel when attachment throws; the next call attaches it and any peer that returned
 * stop()                        // → retires the channel even when a notification throws; a later subscribe gets one channel
 * observer.getServerSnapshot()  // → the hydration seed's status, even after a provider error before attachment
 * fail(error)                   // → after subscribe returned, the listener and the error snapshot see it before fail returns
 * ```
 *
 * The file holds four laws, each stated in the block beside its grammar:
 * hydration error timing (the SSR first-view and ordinary runtime-error
 * contracts), release failure and partial attachment (the observer's
 * subscribe and dispose handle ownership contract), and publication
 * eligibility, whose independent model is an eligibility ledger with the
 * contract and ownership table below. The driver calls the real
 * `createLiveQueryObserver` over a controlled Collection, in granular and
 * wholesale modes.
 *
 * Limits: one row per publication and at most one nested publication per
 * command; controlled empty sources and controlled collaborator failures;
 * hydration, multi-row layout, and framework scheduling have their own owners.
 */
import { fc } from '@fast-check/vitest'
import { describe, expect, vi } from 'vitest'
import { DbClient } from '../src/client.js'
import { createCollection } from '../src/collection/index.js'
import { createLiveQueryObserver } from '../src/live-query-observer.js'
import { finishHistory } from './observer-history-cleanup.js'
import { withOracleCleanup } from './utils.js'
import { differs, oracleProperty, pass } from './oracle-property.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
  rejectAt,
} from './oracle-assertion-adapter.js'
import type { Verdict } from './oracle-property.js'
import type { ChangeMessage } from '../src/types.js'

type Row = { id: string; version: number }

// Keep the mature assertion's matcher, cause, and stack when it supplies a
// comparison. Driver and cleanup exceptions never pass through this adapter.
function comparisonVerdict(
  checkpoint: string,
  law: string,
  compare: () => void,
): Verdict | undefined {
  try {
    compare()
    return undefined
  } catch (error) {
    if (!(error instanceof Error) || error.name !== `AssertionError`)
      throw error
    return {
      kind: `violation`,
      checkpoint,
      law,
      difference: error.message,
      cause: error,
    }
  }
}

/**
 * A hydration seed owns the observer's view before subscription. A provider
 * error before attachment therefore cannot change the first hydration read.
 * Once subscribe has returned, a new provider error is a public publication:
 * its listener and error snapshot must be visible before markError returns.
 * These are the SSR first-view and ordinary runtime-error laws at the core
 * observer boundary; the React runtime receiver checks the framework cut.
 *
 * This independent timing judgment crosses both observer modes, all portable
 * seed statuses, and defined/undefined provider causes. Empty held sources
 * isolate status from error row-retention policy. The pre-attachment path reads
 * the seed before acquiring a subscription, then checks the terminal browser
 * view after its scheduled handoff. The post-subscription path compares at the
 * synchronous provider receipt, so an always-deferred repair cannot pass.
 */
const errorTimingHistory = fc.record({
  mode: fc.constantFrom(`granular` as const, `wholesale` as const),
  errorAt: fc.constantFrom(
    `before-attach` as const,
    `after-subscribe` as const,
  ),
  seedStatus: fc.constantFrom(
    `ready` as const,
    `loading` as const,
    `error` as const,
  ),
  definedCause: fc.boolean(),
})

oracleProperty({
  id: `live-query-observer.hydration-error-timing`,
  law: {
    statement: `The first server read retains its hydration status; a provider error after subscription publishes synchronously, and the settled browser snapshot shows the provider error.`,
    authority: `The established SSR first-view and ordinary runtime-error contracts described above.`,
    limits: `Controlled empty source, portable hydration statuses, both observer modes, and defined or undefined provider causes; framework scheduling has its own receiving witness.`,
  },
  // What this oracle owns: the gap report judges every function in
  // src/live-query-observer.ts by this file's generated and fixed histories of
  // subscribe, publish, markError, and dispose.
  owns: [`src/live-query-observer.ts`],
  histories: {
    arbitrary: errorTimingHistory,
    runs: 64,
    fixedSeeds: [2229],
    states: [
      `granular`,
      `wholesale`,
      `before-attach`,
      `after-subscribe`,
      `ready`,
      `loading`,
      `error`,
      `defined-cause`,
      `undefined-cause`,
    ],
    constructed: [
      {
        name: `error before granular attachment`,
        enters: [`granular`, `before-attach`, `ready`, `defined-cause`],
        build: (generated) => ({
          ...generated,
          mode: `granular` as const,
          errorAt: `before-attach` as const,
          seedStatus: `ready` as const,
          definedCause: true,
        }),
      },
      {
        name: `error after wholesale subscription`,
        enters: [`wholesale`, `after-subscribe`, `loading`, `undefined-cause`],
        build: (generated) => ({
          ...generated,
          mode: `wholesale` as const,
          errorAt: `after-subscribe` as const,
          seedStatus: `loading` as const,
          definedCause: false,
        }),
      },
      {
        name: `error hydration status`,
        enters: [`error`],
        build: (generated) => ({ ...generated, seedStatus: `error` as const }),
      },
    ],
  },
  // The hydration status belongs to authored transport data. The provider's
  // terminal error belongs to the runtime after the subscription boundary.
  model: (history) => history.seedStatus,
  driver: async (history, observe) => {
    let fail: (cause: unknown) => void = () => {
      throw new Error(`provider has not started`)
    }
    const source = createCollection<Row>({
      getKey: (row) => row.id,
      gcTime: 0,
      sync: {
        sync: ({ fail: markError }) => {
          fail = markError
        },
      },
    })
    const client = new DbClient()
    client.hydrate({
      collections: [],
      liveQueries: [
        {
          queryHash: `hydration-error-timing`,
          dehydratedAt: 1,
          snapshot: {
            rows: [],
            ...(history.seedStatus === `ready`
              ? {}
              : { status: history.seedStatus }),
          },
        },
      ],
    })
    const observer = createLiveQueryObserver(source, {
      client,
      mode: history.mode,
      queryHash: `hydration-error-timing`,
    })
    const listener = vi.fn()
    const cause = history.definedCause
      ? new Error(`provider offline`)
      : undefined
    let stop: (() => void) | undefined
    await withOracleCleanup(async () => {
      source.startSyncImmediate()
      if (history.errorAt === `before-attach`) fail(cause)
      observe(`first hydration read`, observer.getServerSnapshot().status)
      stop = observer.subscribe(listener)
      if (history.errorAt === `after-subscribe`) {
        const prefix = listener.mock.calls.length
        fail(cause)
        observe(`provider receipt`, {
          announced: listener.mock.calls.length > prefix,
          status: observer.getSnapshot().status,
        })
      }
      await Promise.resolve()
      observe(`settled subscription`, observer.getSnapshot().status)
      for (const state of [
        history.mode,
        history.errorAt,
        history.seedStatus,
        history.definedCause ? `defined-cause` : `undefined-cause`,
      ])
        observe(`reach`, state)
    }, [
      () => stop?.(),
      () => observer.dispose(),
      () => source.cleanup(),
      () => client.cleanup(),
    ])
  },
  // These are the original three observation cuts. Inspect earlier cuts first
  // so an absent later observation cannot replace their comparison failure.
  check: (history, trace, expected) => {
    const first = differs(
      `first hydration read`,
      `first hydration view belongs to the server`,
      trace.find((entry) => entry.checkpoint === `first hydration read`)?.value,
      expected,
    )
    if (first) return first
    if (history.errorAt === `after-subscribe`) {
      const receipt = differs(
        `provider receipt`,
        `a subscribed provider error publishes synchronously`,
        trace.find((entry) => entry.checkpoint === `provider receipt`)?.value,
        { announced: true, status: `error` },
      )
      if (receipt) return receipt
    }
    return (
      differs(
        `settled subscription`,
        `browser runtime owns the settled subscription`,
        trace.find((entry) => entry.checkpoint === `settled subscription`)
          ?.value,
        `error`,
      ) ?? pass
    )
  },
})

/**
 * A granular subscription's bootstrap completes only on its first row
 * delivery. A source whose sync starts inside subscribeChanges announces its
 * loading and ready transitions as status-only publications before its rows,
 * so the setup's first deliveries carry no rows: they must not complete the
 * bootstrap. A listener throw on the seed rows still rethrows to the
 * subscribe() call that owns the setup and releases its record (issue
 * #2602), and a later subscription seeds from the source's rows. A wholesale
 * setup suppresses listener delivery until it returns, so it has no
 * bootstrap throw to rethrow; that mode belongs to the history property
 * below.
 */
type StatusFirstHistory = {
  activation: `during-subscribe` | `started`
  throwOn: `seed` | `nothing`
}
type StatusFirstExpected = {
  subscribe: { threw: boolean; error?: string }
  deliveries: Array<`status` | `rows`>
  retry: { rows: Array<{ key: string; version: number }>; status: string }
}
const statusFirstHistory: fc.Arbitrary<StatusFirstHistory> = fc.record({
  activation: fc.constantFrom(`during-subscribe` as const, `started` as const),
  throwOn: fc.constantFrom(`seed` as const, `nothing` as const),
})
let statusFirstId = 0
function statusFirstModel(history: StatusFirstHistory): StatusFirstExpected {
  const throwing = history.throwOn === `seed`
  return {
    subscribe: throwing
      ? { threw: true, error: `bootstrap throw` }
      : { threw: false },
    // A source that starts inside subscribeChanges announces its loading and
    // ready transitions before its rows - every status change publishes a
    // synthetic notify - while a started one has nothing left to announce.
    deliveries:
      history.activation === `during-subscribe`
        ? [`status`, `status`, `rows`]
        : [`rows`],
    retry: { rows: [{ key: `row`, version: 1 }], status: `ready` },
  }
}

oracleProperty<StatusFirstHistory, StatusFirstExpected, StatusFirstHistory>({
  id: `live-query-observer.status-first-bootstrap`,
  law: {
    statement: `For every granular subscription whose setup delivers status-only publications before its first row delivery, a listener throw on that row delivery rethrows to the subscribe() call that owns the setup and releases its record; a status-only publication never completes the bootstrap.`,
    authority: `Issue #2602, decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-16: a change listener's throw is reported uncaught outside its setup, which still rethrows to its caller. The bootstrap completes only on the first row delivery (docs/contributing/oracle-reviews/2026-12-16-issue-2602-throwing-subscriber.md, round 4).`,
    limits: `One controlled source that writes one row and marks ready, in granular mode only (a wholesale setup suppresses listener delivery until it returns); the status transitions are that source's loading and ready, and no publication follows the seed.`,
  },
  owns: [`src/live-query-observer.ts`],
  histories: {
    arbitrary: statusFirstHistory,
    runs: 32,
    fixedSeeds: [2229],
    states: [`status-first`, `throwing-seed`],
    constructed: [
      {
        name: `a status notification precedes a throwing seed`,
        enters: [`status-first`, `throwing-seed`],
        build: (generated) => ({
          ...generated,
          activation: `during-subscribe` as const,
          throwOn: `seed` as const,
        }),
      },
      {
        name: `a throwing seed with no earlier notification`,
        enters: [`throwing-seed`],
        build: (generated) => ({
          ...generated,
          activation: `started` as const,
          throwOn: `seed` as const,
        }),
      },
      {
        name: `a status notification precedes a healthy seed`,
        enters: [`status-first`],
        build: (generated) => ({
          ...generated,
          activation: `during-subscribe` as const,
          throwOn: `nothing` as const,
        }),
      },
    ],
  },
  model: statusFirstModel,
  driver: async (history, observe) => {
    const source = createCollection<Row, string>({
      id: `status-first-${statusFirstId++}`,
      getKey: ({ id }) => id,
      startSync: false,
      sync: {
        sync: ({ begin, write, commit, markReady }) => {
          begin()
          write({ type: `insert`, value: { id: `row`, version: 1 } })
          commit()
          markReady()
        },
      },
    })
    const observer = createLiveQueryObserver(source)
    // The first listener's deliveries, as status-only or row batches.
    const deliveries: Array<`status` | `rows`> = []
    let thrown: { error: string } | undefined
    let retryStop: (() => void) | undefined
    await withOracleCleanup(async () => {
      if (history.activation === `started`) source.startSyncImmediate()
      try {
        observer.subscribe((changes) => {
          deliveries.push(changes === undefined ? `status` : `rows`)
          if (history.throwOn === `seed` && changes !== undefined)
            throw new Error(`bootstrap throw`)
        })
      } catch (error) {
        thrown = { error: (error as Error).message }
      }
      observe(
        `subscribe`,
        thrown ? { threw: true, error: thrown.error } : { threw: false },
      )
      observe(`deliveries`, deliveries)
      const retryRows = new Map<string, Row>()
      retryStop = observer.subscribe((changes) => {
        for (const change of changes ?? []) {
          if (change.type === `delete`) retryRows.delete(change.key)
          else retryRows.set(change.key, change.value)
        }
      })
      await new Promise((resolve) => setTimeout(resolve, 0))
      observe(`retry`, {
        rows: Array.from(retryRows, ([key, value]) => ({
          key,
          version: value.version,
        })),
        status: observer.getSnapshot().status,
      })
      const statusFirst =
        deliveries.indexOf(`status`) !== -1 &&
        deliveries.indexOf(`rows`) > deliveries.indexOf(`status`)
      if (statusFirst) observe(`reach`, `status-first`)
      if (history.throwOn === `seed`) observe(`reach`, `throwing-seed`)
    }, [() => retryStop?.(), () => observer.dispose(), () => source.cleanup()])
  },
  // The premise first - the status publications and the seed reach the record
  // in that order - then the law's cut at subscribe, then the released
  // record's replacement.
  check: (history, trace, expected) => {
    const premise = differs(
      `deliveries`,
      `a setup delivers each status-only publication before its seed rows`,
      trace.find((entry) => entry.checkpoint === `deliveries`)?.value,
      expected.deliveries,
    )
    if (premise) return premise
    const subscribe = differs(
      `subscribe`,
      `a granular bootstrap throw reaches its subscribe call`,
      trace.find((entry) => entry.checkpoint === `subscribe`)?.value,
      expected.subscribe,
    )
    if (subscribe) return subscribe
    return (
      differs(
        `retry`,
        `a released record seeds the next subscription from the source's rows`,
        trace.find((entry) => entry.checkpoint === `retry`)?.value,
        expected.retry,
      ) ?? pass
    )
  },
  calibrations: [
    {
      // A setup that a status-only publication completes swallows the seed
      // throw: subscribe returns a live handle for an incomplete start.
      name: `a status-first throwing seed still rethrows to subscribe`,
      law: `a granular bootstrap throw reaches its subscribe call`,
      history: {
        constructed: `a status notification precedes a throwing seed`,
      },
      corrupt: (trace) =>
        trace.some((entry) => entry.checkpoint === `subscribe`)
          ? trace.map((entry) =>
              entry.checkpoint === `subscribe`
                ? { ...entry, value: { threw: false } }
                : entry,
            )
          : undefined,
    },
  ],
})

/**
 * A release retires its logical owner even when application notification throws.
 * Reporting that failure cannot leave the observer attached to zero channels.
 * This is the existing ownership law at teardown rather than construction.
 * The independent judgment is zero channels after release and one after a new
 * returned subscription. A controlled channel release supplies the synchronous
 * collaborator failure after retiring its real Collection handle. First-party
 * event listeners report errors asynchronously and cannot supply this premise.
 * The grammar varies both modes, thrown undefined, and repeated release/retry.
 */
type ReleaseHistory = {
  mode: `granular` | `wholesale`
  undefinedCause: boolean
  repeats: number
}
type ReleasePlan = ReleaseHistory & { failure: Error | undefined }
function releaseModel(history: ReleasePlan) {
  return {
    acquired: 1,
    released: 0,
    failure: { threw: true, error: history.failure },
    retry: { channels: 1, version: 1, announced: true },
  }
}
const releaseHistory: fc.Arbitrary<ReleaseHistory> = fc.record({
  mode: fc.constantFrom(`granular` as const, `wholesale` as const),
  undefinedCause: fc.boolean(),
  repeats: fc.integer({ min: 1, max: 3 }),
})

oracleProperty<ReleaseHistory, ReturnType<typeof releaseModel>, ReleasePlan>({
  id: `live-query-observer.release-failure`,
  law: {
    statement: `Release retires its physical channel even when notification throws; a later explicit subscription acquires one channel and receives the next publication.`,
    authority: `The established observer handle ownership contract described above.`,
    limits: `A controlled collaborator throws after retiring a real Collection handle; both modes, undefined causes, and one to three releases are retained.`,
  },
  owns: [`src/live-query-observer.ts`],
  histories: {
    arbitrary: releaseHistory,
    runs: 40,
    fixedSeeds: [2229],
    states: [
      `granular`,
      `wholesale`,
      `release-error`,
      `retry`,
      `undefined-cause`,
    ],
    constructed: [
      {
        name: `granular undefined release`,
        enters: [`granular`, `release-error`, `retry`, `undefined-cause`],
        build: (generated) => ({
          ...generated,
          mode: `granular`,
          undefinedCause: true,
        }),
      },
      {
        name: `wholesale release`,
        enters: [`wholesale`],
        build: (generated) => ({ ...generated, mode: `wholesale` }),
      },
    ],
  },
  resolve: (history) => ({
    ...history,
    failure: history.undefinedCause
      ? undefined
      : new Error(`release notification`),
  }),
  // A returned handle owns one channel; releasing it owes zero, regardless of
  // the collaborator's result. A fresh returned handle owns one again.
  model: releaseModel,
  driver: async (history, observe) => {
    const failure = history.failure
    let failRelease = false,
      publish = () => {}
    const source = createCollection<Row>({
      getKey: (row) => row.id,
      gcTime: 0,
      sync: {
        sync: ({ begin, write, commit, markReady }) => {
          markReady()
          let version = 0
          publish = () => {
            begin()
            write({
              type: version ? `update` : `insert`,
              value: { id: `a`, version: ++version },
            })
            commit()
          }
        },
      },
    })
    const subscribe = source.subscribeChanges.bind(source)
    const stopFailure = vi
      .spyOn(source, `subscribeChanges`)
      .mockImplementation((...args) => {
        const subscription = subscribe(...args)
        const unsubscribe = subscription.unsubscribe.bind(subscription)
        vi.spyOn(subscription, `unsubscribe`).mockImplementation(() => {
          unsubscribe()
          if (failRelease) {
            failRelease = false
            throw failure
          }
        })
        return subscription
      })
    const observer = createLiveQueryObserver(source, { mode: history.mode })
    let stop: (() => void) | undefined
    await withOracleCleanup(() => {
      observe(`reach`, history.mode)
      for (let i = 0; i < history.repeats; i++) {
        stop = observer.subscribe(() => {})
        observe(`acquire ${i}`, source.subscriberCount)
        failRelease = true
        let outcome = { threw: false, error: undefined as unknown }
        try {
          stop()
        } catch (error) {
          outcome = { threw: true, error }
        }
        stop = undefined
        observe(`release ${i}`, { outcome, channels: source.subscriberCount })
        observe(`reach`, `release-error`)
        if (history.undefinedCause) observe(`reach`, `undefined-cause`)
      }
      const listener = vi.fn()
      stop = observer.subscribe(listener)
      const channels = source.subscriberCount
      observe(`reach`, `retry`)
      publish()
      observe(`retry`, {
        channels,
        version: observer.getSnapshot().state?.get(`a`)?.version,
        announced: listener.mock.calls.length > 0,
      })
    }, [
      () => {
        failRelease = false
        stop?.()
      },
      () => stopFailure.mockRestore(),
      () => observer.dispose(),
      () => source.cleanup(),
    ])
  },
  check: (history, trace, expected) => {
    for (let i = 0; i < history.repeats; i++) {
      const acquired = differs(
        `acquire ${i}`,
        `new ownership has a physical channel`,
        trace.find((entry) => entry.checkpoint === `acquire ${i}`)?.value,
        expected.acquired,
      )
      if (acquired) return acquired
      const release = trace.find((entry) => entry.checkpoint === `release ${i}`)
        ?.value as { outcome: unknown; channels: number } | undefined
      const failure = comparisonVerdict(
        `release ${i}`,
        `release reports the collaborator failure`,
        () => expect(release?.outcome).toEqual(expected.failure),
      )
      if (failure) return failure
      const retired = differs(
        `release ${i}`,
        `throwing release still retires its channel`,
        release?.channels,
        expected.released,
      )
      if (retired) return retired
    }
    return (
      differs(
        `retry`,
        `explicit retry acquires a new channel and publishes`,
        trace.find((entry) => entry.checkpoint === `retry`)?.value,
        expected.retry,
      ) ?? pass
    )
  },
})

/**
 * The setup law also covers failure before subscribeChanges, and a peer that
 * subscribes reentrantly during setup. A failed attempt transfers no physical
 * channel ownership. An already-returned peer record remains a logical owner;
 * the next explicit subscribe reattaches it. This follows subscribe/dispose's
 * handle ownership contract. A throwing `health:change` registration, which
 * the observer makes before subscribeChanges, supplies controlled early
 * failure; no failing registration transfers an unreturned handle.
 */
type PartialAttachHistory = {
  mode: `granular` | `wholesale`
  failureAt: `health` | `sync`
  reenter: boolean
  failures: number
}
type PartialAttachPlan = PartialAttachHistory & { failure: Error }
function partialAttachModel(history: PartialAttachPlan) {
  return {
    failure: history.failure,
    peer: history.reenter,
    retired: { statusLeases: 0, layoutLeases: 0, healthLeases: 0, source: 0 },
    retryChannels: 1,
    version: 1,
  }
}
const partialAttachHistory: fc.Arbitrary<PartialAttachHistory> = fc.record({
  mode: fc.constantFrom(`granular` as const, `wholesale` as const),
  failureAt: fc.constantFrom(`health` as const, `sync` as const),
  reenter: fc.boolean(),
  failures: fc.integer({ min: 1, max: 2 }),
})

oracleProperty<
  PartialAttachHistory,
  ReturnType<typeof partialAttachModel>,
  PartialAttachPlan
>({
  id: `live-query-observer.partial-attach`,
  law: {
    statement: `A failed attachment returns no physical ownership, preserves a returned logical peer, and allows the next explicit subscription to attach that peer.`,
    authority: `The observer subscribe/dispose handle ownership contract described above.`,
    limits: `Controlled health-registration or sync failure, both observer modes, optional reentrant peer, and one or two failures.`,
  },
  owns: [`src/live-query-observer.ts`],
  histories: {
    arbitrary: partialAttachHistory,
    runs: 60,
    fixedSeeds: [2229],
    states: [`early-failure`, `sync-failure`, `surviving-peer`, `no-peer`],
    constructed: [
      {
        name: `early failure retains a peer`,
        enters: [`early-failure`, `surviving-peer`],
        build: (generated) => ({
          ...generated,
          failureAt: `health`,
          reenter: true,
        }),
      },
      {
        name: `sync failure without a peer`,
        enters: [`sync-failure`, `no-peer`],
        build: (generated) => ({
          ...generated,
          failureAt: `sync`,
          reenter: false,
        }),
      },
    ],
  },
  resolve: (history) => ({ ...history, failure: new Error(`setup failure`) }),
  // A failed acquisition owns no physical channels. The logical peer is the
  // caller that returned during setup, and the successful retry owns one.
  model: partialAttachModel,
  driver: async (history, observe) => {
    const failure = history.failure
    let failing = true
    let reentered = false
    let peerStop: (() => void) | undefined
    let publish = () => {}
    const peer = vi.fn()
    let healthLeases = 0
    const source = createCollection<Row>({
      getKey: (row) => row.id,
      gcTime: 0,
      sync: {
        sync: ({ begin, write, commit, markReady }) => {
          if (failing && history.failureAt === `sync`) throw failure
          markReady()
          publish = () => {
            begin()
            write({ type: `insert`, value: { id: `a`, version: 1 } })
            commit()
          }
        },
      },
    })
    let statusLeases = 0
    const on = source.on.bind(source)
    source.on = (event, listener) => {
      if (event === `health:change`) {
        if (history.reenter && !reentered) {
          reentered = true
          peerStop = observer.subscribe(peer)
        }
        if (failing && history.failureAt === `health`) throw failure
        const stopHealth = on(event, listener)
        healthLeases++
        let active = true
        return () => {
          if (active) {
            active = false
            healthLeases--
            stopHealth()
          }
        }
      }
      const stop = on(event, listener)
      if (event !== `status:change`) return stop
      statusLeases++
      let active = true
      return () => {
        if (active) {
          active = false
          statusLeases--
          stop()
        }
      }
    }
    let layoutLeases = 0
    const subscribeLayout = source._subscribeLayoutChanges.bind(source)
    vi.spyOn(source, `_subscribeLayoutChanges`).mockImplementation(
      (listener) => {
        const stop = subscribeLayout(listener)
        layoutLeases++
        return () => {
          layoutLeases--
          stop()
        }
      },
    )
    const observer: ReturnType<
      typeof createLiveQueryObserver<Row, string | number>
    > = createLiveQueryObserver(source, { mode: history.mode })
    let stop: (() => void) | undefined
    const leases = () => ({
      statusLeases,
      layoutLeases,
      healthLeases,
      source: source.subscriberCount,
    })
    await withOracleCleanup(async () => {
      for (let i = 0; i < history.failures; i++) {
        let outcome = { threw: false, error: undefined as unknown }
        try {
          observer.subscribe(() => {})
        } catch (error) {
          outcome = { threw: true, error }
        }
        observe(`failed attachment ${i}`, {
          outcome,
          peer: Boolean(peerStop),
          leases: leases(),
        })
        observe(
          `reach`,
          history.failureAt === `health` ? `early-failure` : `sync-failure`,
        )
        observe(`reach`, peerStop ? `surviving-peer` : `no-peer`)
        await source.cleanup()
      }
      failing = false
      stop = observer.subscribe(() => {})
      const channels = source.subscriberCount
      publish()
      observe(`retry`, {
        channels,
        version: observer.getSnapshot().state?.get(`a`)?.version,
        peerAnnounced: peer.mock.calls.length > 0,
      })
      stop()
      peerStop?.()
      observe(`released retry`, leases())
    }, [
      () => stop?.(),
      () => peerStop?.(),
      () => observer.dispose(),
      () => source.cleanup(),
    ])
  },
  check: (history, trace, expected) => {
    for (let i = 0; i < history.failures; i++) {
      const failed = trace.find(
        (entry) => entry.checkpoint === `failed attachment ${i}`,
      )?.value as
        | {
            outcome: { threw: boolean; error: unknown }
            peer: boolean
            leases: unknown
          }
        | undefined
      const thrown = comparisonVerdict(
        `failed attachment ${i}`,
        `attachment reports the setup failure`,
        () =>
          expect(() => {
            if (failed?.outcome.threw) throw failed.outcome.error
          }).toThrow(expected.failure),
      )
      if (thrown) return thrown
      const ownership = differs(
        `failed attachment ${i}`,
        `failure returns no physical ownership and keeps its logical peer`,
        { peer: failed?.peer, leases: failed?.leases },
        { peer: expected.peer, leases: expected.retired },
      )
      if (ownership) return ownership
    }
    const retry = trace.find((entry) => entry.checkpoint === `retry`)?.value as
      { channels: number; version: number; peerAnnounced: boolean } | undefined
    const attached = differs(
      `retry`,
      `explicit retry attaches and publishes`,
      { channels: retry?.channels, version: retry?.version },
      { channels: expected.retryChannels, version: expected.version },
    )
    if (attached) return attached
    if (expected.peer) {
      const peer = differs(
        `retry`,
        `retry announces to the surviving peer`,
        retry?.peerAnnounced,
        true,
      )
      if (peer) return peer
    }
    return (
      differs(
        `released retry`,
        `all acquired channels are released`,
        trace.find((entry) => entry.checkpoint === `released retry`)?.value,
        expected.retired,
      ) ?? pass
    )
  },
})

type Mode = `granular` | `wholesale`
type Reaction =
  | `none`
  | `nested`
  | `throw`
  | `nestedThrow`
  | `removePeer`
  | `addPeer`
  | `dispose`
type Command =
  | { type: `subscribe`; listener: number }
  | { type: `unsubscribe`; listener: number }
  | {
      type: `publish`
      version: number
      nestedVersion: number
      reactor: number
      peer: number
      reaction: Reaction
      // The peer listener also throws its own failure, after the reactor in
      // delivery order when it follows it (issue #2602: every throw is
      // reported uncaught, not just the first).
      secondThrower: boolean
      // Both throwing listeners throw undefined instead of an Error.
      throwUndefined: boolean
      // The peer an addPeer reaction subscribes throws on its deferred
      // seed: the baseline failure retires the record.
      throwingSeed?: boolean
      // The addPeer reactor also writes nestedVersion right after the peer
      // mounts: that write's publication queues behind the peer's seed and
      // names the peer among its recipients.
      addPeerWrites?: boolean
    }
  | { type: `dispose` }
  // A listener subscribes at rest; during its own seed it mounts `peer`,
  // then `secondPeer`, and then writes `version`. Without a seed call
  // (wholesale, the first subscriber, or no visible row) it is a plain
  // subscribe. Only `peer` may throw on its seed; the second peer's seed is
  // then still queued, and it does not name the first. With `selfThrows` the
  // listener itself throws after its write, during its own setup, so
  // subscribe() throws. With `secondPeerVersion` the second peer writes that
  // version on its own seed, a publication emitted after any setup throw.
  | {
      type: `mountOnSeed`
      listener: number
      peer: number
      secondPeer: number
      version: number
      throwingSeed: boolean
      selfThrows: boolean
      secondPeerVersion: number | undefined
    }

type RecordedChange =
  | { type: `insert` | `delete`; key: string; version: number }
  | {
      type: `update`
      key: string
      version: number
      previousVersion: number
    }
type VisibleRow = { key: string; version: number }
type Delivery = {
  listener: number
  changes: Array<RecordedChange> | undefined
  rows: Array<VisibleRow>
  bootstrap: boolean
}
type ListenerModel = { active: boolean; version?: number }
type Model = {
  disposed: boolean
  sourceVersion?: number
  listeners: Map<number, ListenerModel>
  order: Array<number>
  deliveries: Array<Delivery>
}
type CommandType = Command[`type`]
type Reach = {
  commands: Record<CommandType, number>
  reactions: Record<Reaction, number> & {
    secondThrow: number
    throwUndefined: number
    seedThrow: number
    addPeerWrite: number
    retiredInFlight: number
    setupCutOff: number
    writeAfterSetupCutOff: number
  }
}
type DeliveryMutant =
  | `dropPeerAfterThrow`
  | `duplicateBootstrap`
  | `reentrantOutOfOrder`
  | `earlyPeerDelivery`
type RunOptions = {
  mutant?: DeliveryMutant
  reach?: Reach
}

/**
 * # Which listeners may receive each live-query publication?
 *
 * The model is an eligibility ledger, not a second dispatch queue. Each
 * listener is active or inactive and may hold one reconstructed row version.
 * A publication snapshots eligible listeners in subscription order. Reentrant
 * publications join the FIFO behind it. Removing, adding, throwing, or
 * disposing during delivery affects later work according to the table below.
 *
 * Generated subscribe, unsubscribe, publish, and dispose histories drive both
 * granular and wholesale observers. The driver compares exact listener order,
 * multiplicity, raw batches, reconstructed rows, bootstrap flags, and, for a
 * throwing reaction, a normally returning publish with the throw reported
 * uncaught (issue #2602). Fixed histories prove every command and reaction is
 * reachable; observation mutants calibrate the comparisons.
 *
 * Hydration, status scheduling, resource ownership, and multi-row layout have
 * separate focused owners. This model stays one-row on purpose: listener
 * eligibility is independent of query layout.
 *
 * ## Contract and ownership table

| Contract | History/domain | Production path | Observation and checkpoint | Owner and limits |
| --- | --- | --- | --- | --- |
| bootstrap mode | subscribe before/after one visible row, granular/wholesale | createLiveQueryObserver -> subscribe/attach/seed | exact raw batch and reconstructed rows after subscribe | this generated oracle; one fixed key, no layout/order claim |
| publication eligibility | subscribe, unsubscribe, add/remove peer during dispatch | notify -> emit -> flushPublications | exact target order, multiplicity, raw batch, reconstructed/direct rows after each command | this generated oracle |
| FIFO reentry | a listener publishes one nested update | emit -> publicationQueue -> flushPublications | outer delivery precedes nested delivery for every eligible listener | this generated oracle; one nested level per command |
| disposal | top-level or listener-triggered disposal | dispose -> detach/queue clear | in-flight cutoff and absence of later delivery | this generated oracle |
| listener failures | ordinary/reentrant/dispose, a second throwing listener, thrown undefined | flushPublications failure capture | peer rows, one uncaught report per throwing listener in delivery order, and no surfaced error | this generated oracle and the core publication owner (issue #2602) |
| setup cut-off | a late subscriber writes and then throws during its own setup; a peer may write again in the same flush | flushPublications inline bootstrap failure | subscribe() throws that listener's error; the listener receives nothing after the throw, not even its own queued write; the other listeners receive the write | this generated oracle (decision 2026-12-22, #2607) |
| baseline cut-off | a late peer whose deferred seed throws, with a write queued behind its seed (a late subscriber mounts one or two peers and writes during its own seed) or held by the Collection (a listener writes during a rows delivery) | flushPublications deferred-seed retirement | the peer receives its seed and nothing after it, not even the update already queued; the other listeners receive that update | this generated oracle (decision 2026-12-22, #2607); a mid-delivery `unsubscribe()` keeps the in-flight rule |
| logical subscription identity | same callback subscribed twice | SubscriptionRecord lifecycle | independent teardown/call count | focused `live-query-observer.test.ts` test `treats two subscriptions with the same callback as independent` |
| readiness/stale ready | unsubscribe/resubscribe and dispose before markReady | status listener -> notify(undefined) | exact ready-notify count | focused `live-query-observer.test.ts` tests `fires the ready notify once...`, `emits exactly one post-bootstrap...`; stale-ready calibration below |
| hydration handoff | server seed followed by live readiness | DbClient hydrate -> syncHydrationState/handoffHydrationSeed | atomic visible rows/batch at handoff | focused `live-query-observer.test.ts` tests `shows a hydrated result...` and `delivers an atomic hydrated-to-live diff...` |
| hydration under terminal statuses | seed crossed with `error`, `crashed`, `cleaned-up`, restart, and attach order | DbClient hydrate -> getSnapshot/notify/attach | status, flags, rows, and announced changes after each step | generated `live-query-observer-hydration-oracle.property.test.ts` |
| stale server data | server snapshot arrives after live readiness | client event -> syncHydrationState/markLiveResultAuthoritative | live rows remain visible and stale snapshot is consumed | focused `live-query-observer.test.ts` test `ignores a server snapshot that arrives after browser sync is ready` |
| errors | live/status or streamed error before/after hydration authority | status/client event -> getError/getSnapshot | error identity, status, and retained rows | focused `live-query-observer.test.ts` tests `publishes a live error...`, `exposes a streamed query error...`, and `ignores a server failure...` |
| source authority | abandoned read, consumed seed, or later observer | syncHydrationState -> markLiveResultAuthoritative/_consumeLiveQueryResult | which server/live result remains authoritative | focused `live-query-observer.test.ts` tests `does not consume...abandoned render`, `does not replay...later observer`, and the stale-server tests |
| client resource lifecycle | preload/dehydrate/cleanup and streamed results | DbClient live-query registry | result/error/cleanup ownership | focused `db-client.test.ts`; framework/native wiring remains outside this oracle |

 * The generated owner compares one-row insert/update histories. It preserves the
raw callback batch, but does not claim multi-row layout/order, hydration,
status scheduling, preload, framework wiring, or native boundaries.
 * The controlled source synchronously commits one change per publication. This
 * tests the observer's response to that source event shape; it does not show
 * that a remote provider produces it.
 *
 * Grammar controls: fixed reaction histories reconstruct every declared
 * command and callback action, while the two-publication add-peer history
 * distinguishes current-dispatch eligibility from the next publication.
 * An add-peer reactor may also write right after the peer mounts. During a
 * rows delivery the Collection holds that write until the observer's queue
 * drains; a late subscriber that mounts a peer and writes during its own
 * seed (mountOnSeed) is outside any Collection publication, so its update
 * queues behind the peer's seed. Only the second separates a cut-off
 * checked when an update is queued from one checked when it is delivered.
 * Its second peer's seed is queued too but names only that peer, so the
 * first peer's cut-off must leave it untouched.
 * Removing listener identity loses peer removal/addition; removing the second
 * version loses FIFO reentry; removing mode loses the bootstrap distinction.
 * Versions span -20..20, listener IDs 0..3, and histories 1..30 commands;
 * equal nested and outer versions are the no-change margin. A repeated
 * subscribe for one active model ID is excluded from the accepted action
 * history (the driver skips it); independent subscriptions of one callback
 * belong to the focused identity test above.
 */

const reactions: ReadonlyArray<Reaction> = [
  `none`,
  `nested`,
  `throw`,
  `nestedThrow`,
  `removePeer`,
  `addPeer`,
  `dispose`,
]

const listener = fc.integer({ min: 0, max: 3 })
const command = fc.oneof(
  fc.record({ type: fc.constant(`subscribe` as const), listener }),
  fc.record({ type: fc.constant(`unsubscribe` as const), listener }),
  fc.record({
    type: fc.constant(`publish` as const),
    version: fc.integer({ min: -20, max: 20 }),
    nestedVersion: fc.integer({ min: -20, max: 20 }),
    reactor: listener,
    peer: listener,
    reaction: fc.constantFrom<Reaction>(...reactions),
    secondThrower: fc.boolean(),
    throwUndefined: fc.boolean(),
    throwingSeed: fc.option(fc.boolean(), { nil: undefined }),
    addPeerWrites: fc.option(fc.boolean(), { nil: undefined }),
  }),
  fc.record({ type: fc.constant(`dispose` as const) }),
  fc.record({
    type: fc.constant(`mountOnSeed` as const),
    listener,
    peer: listener,
    secondPeer: listener,
    version: fc.integer({ min: -20, max: 20 }),
    throwingSeed: fc.boolean(),
    selfThrows: fc.boolean(),
    secondPeerVersion: fc.option(fc.integer({ min: -20, max: 20 }), {
      nil: undefined,
    }),
  }),
)

let collectionId = 0

function emptyReach(): Reach {
  return {
    commands: {
      subscribe: 0,
      unsubscribe: 0,
      publish: 0,
      dispose: 0,
      mountOnSeed: 0,
    },
    reactions: {
      none: 0,
      nested: 0,
      throw: 0,
      nestedThrow: 0,
      removePeer: 0,
      addPeer: 0,
      dispose: 0,
      secondThrow: 0,
      throwUndefined: 0,
      seedThrow: 0,
      addPeerWrite: 0,
      retiredInFlight: 0,
      setupCutOff: 0,
      writeAfterSetupCutOff: 0,
    },
  }
}

function recordedChanges(
  changes: Array<ChangeMessage<Row, string>> | undefined,
): Array<RecordedChange> | undefined {
  return changes?.map((change) =>
    change.type === `update`
      ? {
          type: change.type,
          key: change.key,
          version: change.value.version,
          previousVersion: change.previousValue!.version,
        }
      : {
          type: change.type,
          key: change.key,
          version: change.value.version,
        },
  )
}

function visibleRows(rows: ReadonlyMap<string, Row>): Array<VisibleRow> {
  return Array.from(rows, ([key, row]) => ({ key, version: row.version }))
}

function publicationChanges(
  version: number,
  previousVersion: number | undefined,
): Array<RecordedChange> {
  return previousVersion === undefined
    ? [{ type: `insert`, key: `row`, version }]
    : [
        {
          type: `update`,
          key: `row`,
          version,
          previousVersion,
        },
      ]
}

function activeListeners(model: Model): Array<number> {
  return model.order.filter((id) => model.listeners.get(id)?.active)
}

function deliver(
  model: Model,
  targets: ReadonlyArray<number>,
  version: number,
  bootstrap: boolean,
  changes: Array<RecordedChange>,
): void {
  for (const id of targets) {
    if (model.disposed) return
    model.deliveries.push({
      listener: id,
      changes,
      rows: [{ key: `row`, version }],
      bootstrap,
    })
    model.listeners.get(id)!.version = version
  }
}

function subscribeModel(model: Model, mode: Mode, id: number): boolean {
  if (model.disposed || model.listeners.get(id)?.active) return false
  model.listeners.set(id, { active: true })
  model.order = [...model.order.filter((candidate) => candidate !== id), id]
  if (mode === `granular` && model.sourceVersion !== undefined) {
    deliver(model, [id], model.sourceVersion, true, [
      { type: `insert`, key: `row`, version: model.sourceVersion },
    ])
  }
  return true
}

type MountOnSeedOutcome = {
  accepted: boolean
  // The listener's seed call ran its reaction.
  reacts: boolean
  peerAdded: boolean
  secondPeerAdded: boolean
  seedThrow?: number
  failures: Array<unknown>
  // The listener's own setup throw, which subscribe() throws to its caller.
  setupFailure?: Error
}

function mountOnSeedModel(
  model: Model,
  mode: Mode,
  commandValue: Extract<Command, { type: `mountOnSeed` }>,
): MountOnSeedOutcome {
  // A seed call reaches the listener only for a late granular subscriber
  // over a visible row; the first subscriber attaches instead, and a
  // wholesale setup delivers nothing before it returns.
  const attached = activeListeners(model).length > 0
  const previousVersion = model.sourceVersion
  if (!subscribeModel(model, mode, commandValue.listener))
    return {
      accepted: false,
      reacts: false,
      peerAdded: false,
      secondPeerAdded: false,
      failures: [],
    }
  if (mode !== `granular` || previousVersion === undefined || !attached)
    return {
      accepted: true,
      reacts: false,
      peerAdded: false,
      secondPeerAdded: false,
      failures: [],
    }
  const { listener: id, peer, secondPeer, version } = commandValue
  const mount = (candidate: number): boolean => {
    if (candidate === id || model.listeners.get(candidate)?.active) return false
    model.listeners.set(candidate, { active: true })
    model.order = [
      ...model.order.filter((other) => other !== candidate),
      candidate,
    ]
    return true
  }
  const peerAdded = mount(peer)
  const secondPeerAdded = mount(secondPeer)
  // A listener that throws during its own setup, after its write, is cut
  // off at the throw: its subscribe() throws, and the observer calls it no
  // more, not even for the write's update already queued (decision by Kyle
  // Mathews, GitHub KyleAMathews, 2026-12-22, #2607).
  const setupFailure = commandValue.selfThrows
    ? new Error(`listener ${id} failed`)
    : undefined
  // The write runs outside any Collection publication, so it is emitted at
  // once: its update names every listener active now, the peer included.
  const writes = version !== previousVersion
  const targets = writes ? activeListeners(model) : []
  model.sourceVersion = version
  if (setupFailure) model.listeners.get(id)!.active = false
  // Each peer's seed was queued at its subscribe, before the write, so it
  // carries the row as it was then; the seeds are delivered in mount order.
  let seedThrow: number | undefined
  const failures: Array<unknown> = []
  if (peerAdded) {
    deliver(model, [peer], previousVersion, true, [
      { type: `insert`, key: `row`, version: previousVersion },
    ])
    if (commandValue.throwingSeed) {
      // The baseline failure reports uncaught and cuts the peer off.
      seedThrow = peer
      failures.push(new Error(`listener ${peer} failed`))
      model.listeners.get(peer)!.active = false
    }
  }
  // The second peer's seed names only that peer, so the first peer's
  // cut-off does not touch it.
  if (secondPeerAdded)
    deliver(model, [secondPeer], previousVersion, true, [
      { type: `insert`, key: `row`, version: previousVersion },
    ])
  // The second peer's write on its seed is emitted then, after every cut-off
  // above: its update names only the listeners still active, and it is
  // queued behind the first write's update.
  const laterVersion = commandValue.secondPeerVersion
  const laterWrites =
    secondPeerAdded && laterVersion !== undefined && laterVersion !== version
  const laterTargets = laterWrites ? activeListeners(model) : []
  if (laterWrites) model.sourceVersion = laterVersion
  if (writes)
    // A peer cut off by its baseline receives no further delivery,
    // including this update, queued before the throw (decision by Kyle
    // Mathews, GitHub KyleAMathews, 2026-12-22, #2607).
    deliver(
      model,
      targets.filter(
        (target) => target !== seedThrow && !(setupFailure && target === id),
      ),
      version,
      false,
      publicationChanges(version, previousVersion),
    )
  if (laterWrites)
    deliver(
      model,
      laterTargets,
      laterVersion,
      false,
      publicationChanges(laterVersion, version),
    )
  return {
    accepted: true,
    reacts: true,
    peerAdded,
    secondPeerAdded,
    seedThrow,
    failures,
    setupFailure,
  }
}

function unsubscribeModel(model: Model, id: number): boolean {
  const record = model.listeners.get(id)
  if (!record?.active || model.disposed) return false
  record.active = false
  return true
}

function publishModel(
  model: Model,
  mode: Mode,
  commandValue: Extract<Command, { type: `publish` }>,
): {
  reactor?: number
  peer?: number
  addedPeer?: boolean
  seedThrow?: number
  failures: Array<{ listener: number; failure: unknown }>
} {
  const previousVersion = model.sourceVersion
  const changed = previousVersion !== commandValue.version
  model.sourceVersion = commandValue.version
  if (model.disposed || !changed) return { failures: [] }
  const targets = activeListeners(model)
  if (targets.length === 0) return { failures: [] }
  const reactor = targets[commandValue.reactor % targets.length]!
  const peer =
    commandValue.reaction === `addPeer`
      ? commandValue.peer
      : targets[commandValue.peer % targets.length]!
  const throwing =
    commandValue.reaction === `throw` || commandValue.reaction === `nestedThrow`
  // Each throwing listener reports its own failure uncaught, once, in
  // delivery order (issue #2602); a falsy thrown value reports as itself.
  const failures: Array<{ listener: number; failure: unknown }> = []
  const failureOf = (id: number) =>
    commandValue.throwUndefined ? undefined : new Error(`listener ${id} failed`)
  let nestedTargets: Array<number> | undefined
  let lateBootstrap: number | undefined
  let seedThrow: number | undefined
  let addedPeer = false
  let disposedDuringDelivery = false

  for (const id of targets) {
    if (disposedDuringDelivery) break
    deliver(
      model,
      [id],
      commandValue.version,
      false,
      publicationChanges(commandValue.version, previousVersion),
    )
    if (throwing && id === reactor)
      failures.push({ listener: id, failure: failureOf(id) })
    else if (throwing && commandValue.secondThrower && id === peer)
      failures.push({ listener: id, failure: failureOf(id) })
    if (id !== reactor) continue
    if (
      commandValue.reaction === `nested` ||
      commandValue.reaction === `nestedThrow`
    ) {
      model.sourceVersion = commandValue.nestedVersion
      if (commandValue.nestedVersion !== commandValue.version) {
        nestedTargets = activeListeners(model)
      }
    } else if (commandValue.reaction === `removePeer`) {
      model.listeners.get(peer)!.active = false
    } else if (commandValue.reaction === `addPeer`) {
      if (!model.listeners.get(peer)?.active) {
        model.listeners.set(peer, { active: true })
        model.order = [
          ...model.order.filter((candidate) => candidate !== peer),
          peer,
        ]
        addedPeer = true
        if (mode === `granular`) {
          lateBootstrap = peer
          if (commandValue.throwingSeed) seedThrow = peer
        }
      }
      // The reactor then writes: like a nested publication, it reaches every
      // listener active now, the peer included, after the work already
      // queued - so after the peer's seed.
      if (commandValue.addPeerWrites) {
        model.sourceVersion = commandValue.nestedVersion
        if (commandValue.nestedVersion !== commandValue.version)
          nestedTargets = activeListeners(model)
      }
    } else if (commandValue.reaction === `dispose`) {
      disposeModel(model)
      disposedDuringDelivery = true
    }
  }
  // The late peer's seed was queued before any write the reactor made after
  // mounting it, so it is delivered first.
  if (lateBootstrap !== undefined && !disposedDuringDelivery) {
    deliver(model, [lateBootstrap], commandValue.version, true, [
      { type: `insert`, key: `row`, version: commandValue.version },
    ])
    if (seedThrow !== undefined) {
      // The added peer's deferred baseline fails after its subscribe
      // returned: the throw reports uncaught and the record retires - it
      // receives no later publication (decision by Kyle Mathews, GitHub
      // KyleAMathews, 2026-12-17, #2607).
      failures.push({ listener: seedThrow, failure: failureOf(seedThrow) })
      model.listeners.get(seedThrow)!.active = false
    }
  }
  if (nestedTargets && !disposedDuringDelivery) {
    // A peer whose deferred baseline threw receives no further delivery,
    // including this update, queued before the throw (decision by Kyle
    // Mathews, GitHub KyleAMathews, 2026-12-22, #2607). A listener that
    // unsubscribed mid-delivery is not retired this way: its in-flight rule
    // is unchanged.
    deliver(
      model,
      nestedTargets.filter((id) => id !== seedThrow),
      commandValue.nestedVersion,
      false,
      publicationChanges(commandValue.nestedVersion, commandValue.version),
    )
  }
  return { reactor, peer, addedPeer, seedThrow, failures }
}

function disposeModel(model: Model): void {
  model.disposed = true
  for (const listenerModel of model.listeners.values()) {
    listenerModel.active = false
  }
}

function assertHistory(
  history: ReadonlyArray<Command>,
  checkpoint: number,
  actual: ReadonlyArray<Delivery>,
  expected: ReadonlyArray<Delivery>,
): void {
  oracleAssertion(`assertHistory:988`, () =>
    expect(actual, JSON.stringify({ history, checkpoint })).toEqual(expected),
  )
}

function deliveryVersion(delivery: Delivery): number | undefined {
  return delivery.rows.find(({ key }) => key === `row`)?.version
}

function applyDeliveryMutant(
  actual: ReadonlyArray<Delivery>,
  mutant: DeliveryMutant | undefined,
): Array<Delivery> {
  const corrupted = [...actual]
  if (mutant === `dropPeerAfterThrow`) {
    const index = corrupted.findIndex(
      (delivery) =>
        delivery.listener === 1 &&
        !delivery.bootstrap &&
        deliveryVersion(delivery) === 1,
    )
    if (index >= 0) corrupted.splice(index, 1)
  } else if (mutant === `duplicateBootstrap`) {
    const index = corrupted.findIndex((delivery) => delivery.bootstrap)
    if (index >= 0) corrupted.splice(index, 0, corrupted[index]!)
  } else if (mutant === `reentrantOutOfOrder`) {
    const outer = corrupted.findIndex(
      (delivery) => delivery.listener === 1 && deliveryVersion(delivery) === 1,
    )
    const nested = corrupted.findIndex(
      (delivery) => delivery.listener === 1 && deliveryVersion(delivery) === 2,
    )
    if (outer >= 0 && nested >= 0) {
      const outerDelivery = corrupted[outer]!
      corrupted[outer] = corrupted[nested]!
      corrupted[nested] = outerDelivery
    }
  } else if (mutant === `earlyPeerDelivery`) {
    const outer = corrupted.findIndex(
      (delivery) => delivery.listener === 0 && deliveryVersion(delivery) === 1,
    )
    if (outer >= 0) {
      corrupted.splice(outer + 1, 0, {
        ...corrupted[outer]!,
        listener: 1,
        bootstrap: false,
      })
    }
  }
  return corrupted
}

async function runHistory(
  mode: Mode,
  history: Array<Command>,
  options: RunOptions = {},
): Promise<Reach> {
  let current: Row | undefined
  let publish!: (version: number) => void
  const source = createCollection<Row, string>({
    id: `observer-history-${collectionId++}`,
    getKey: ({ id }) => id,
    startSync: false,
    sync: {
      sync: ({ begin, write, commit, markReady }) => {
        publish = (version) => {
          const next = { id: `row`, version }
          const previous = current
          current = next
          begin()
          write({ type: previous ? `update` : `insert`, value: next })
          commit()
        }
        markReady()
      },
    },
  })
  source.startSyncImmediate()
  const observer = createLiveQueryObserver(source, { mode })
  const model: Model = {
    disposed: false,
    listeners: new Map(),
    order: [],
    deliveries: [],
  }
  const actual: Array<Delivery> = []
  const reconstructed = new Map<number, Map<string, Row>>()
  const unsubscribers = new Map<number, () => void>()
  const queuedBootstraps = new Set<number>()
  const reach = options.reach ?? emptyReach()
  let subscribingListener: number | undefined
  let armed:
    | {
        reactor: number
        peer: number
        reaction: Reaction
        nestedVersion: number
        addedPeer?: boolean
        // The failure each throwing listener throws, keyed by listener id:
        // the reactor and, when armed, the peer (issue #2602: every throw is
        // reported uncaught, not only the first).
        failures: Map<number, unknown>
        // Listener ids that have thrown for this publication.
        fired: Set<number>
        // The failures are undefined rather than Errors.
        throwUndefined: boolean
        // The added peer whose deferred seed throws.
        seedThrow?: number
        // The reactor writes nestedVersion right after it mounts the peer.
        addPeerWrites: boolean
      }
    | undefined

  // A mountOnSeed command's reaction, run by its listener's seed call.
  let seedReaction:
    | {
        listener: number
        peer: number
        secondPeer: number
        version: number
        peerAdded: boolean
        secondPeerAdded: boolean
        failure: unknown
        // The write changes the row, so its update is published.
        changes: boolean
        fired: boolean
        // The write's publish returned before the peer's seed ran.
        wrote: boolean
        // The listener throws this after its write, during its own setup.
        setupFailure?: Error
        // The second peer writes this on its own seed.
        secondPeerVersion: number | undefined
      }
    | undefined
  // A mounted peer that writes a version on its own seed.
  const seedWriters = new Map<number, number>()
  // A mounted peer that throws its failure on its own seed.
  const seedThrowers = new Map<number, unknown>()

  // A listener's bootstrap is its first delivery: during its own subscribe
  // call, or its queued seed. A later delivery inside that call (a write it
  // made during its seed) is an ordinary publication.
  const inlineBootstrapped = new Set<number>()
  const subscribe = (id: number, bootstrapQueued = false): void => {
    reconstructed.set(id, new Map())
    inlineBootstrapped.delete(id)
    if (bootstrapQueued) queuedBootstraps.add(id)
    const outerSubscriber = subscribingListener
    subscribingListener = id
    let unsubscribe!: () => void
    try {
      unsubscribe = observer.subscribe((changes) => {
        const rows = reconstructed.get(id)!
        if (mode === `granular`) {
          for (const change of changes ?? []) {
            if (change.type === `delete`) rows.delete(change.key)
            else rows.set(change.key, change.value)
          }
        } else {
          rows.clear()
          for (const [key, row] of observer.getSnapshot().state ?? []) {
            rows.set(key, row)
          }
        }
        const inlineBootstrap =
          subscribingListener === id && !inlineBootstrapped.has(id)
        if (inlineBootstrap) inlineBootstrapped.add(id)
        actual.push({
          listener: id,
          changes: recordedChanges(changes),
          rows: visibleRows(rows),
          bootstrap: inlineBootstrap || queuedBootstraps.delete(id),
        })

        const onSeed = seedReaction
        if (onSeed && id === onSeed.listener && !onSeed.fired) {
          onSeed.fired = true
          if (onSeed.peerAdded) {
            if (onSeed.failure !== undefined)
              seedThrowers.set(onSeed.peer, onSeed.failure)
            subscribe(onSeed.peer, true)
          }
          if (onSeed.secondPeerAdded) {
            if (onSeed.secondPeerVersion !== undefined)
              seedWriters.set(onSeed.secondPeer, onSeed.secondPeerVersion)
            subscribe(onSeed.secondPeer, true)
          }
          publish(onSeed.version)
          onSeed.wrote = true
          if (onSeed.setupFailure) {
            // The setup fails while the write's update is already in line
            // behind it: the state the setup cut-off law speaks about.
            if (onSeed.changes) reach.reactions.setupCutOff++
            throw onSeed.setupFailure
          }
          return
        }
        if (seedWriters.has(id)) {
          const version = seedWriters.get(id)!
          seedWriters.delete(id)
          const writeChanges = version !== current?.version
          publish(version)
          // A write emitted after a setup throw in the same flush: the
          // failed listener must not be among its recipients.
          if (onSeed?.setupFailure && writeChanges)
            reach.reactions.writeAfterSetupCutOff++
          return
        }
        if (seedThrowers.has(id)) {
          const failure = seedThrowers.get(id)
          seedThrowers.delete(id)
          reach.reactions.seedThrow++
          // The baseline fails while the write's update is already in line
          // behind it: the state the in-flight cut-off law speaks about.
          if (onSeed?.wrote && onSeed.changes) reach.reactions.retiredInFlight++
          throw failure
        }

        if (!armed) return
        const reaction = armed
        const isReactor = id === reaction.reactor
        if (!isReactor && !reaction.failures.has(id)) return
        if (isReactor) {
          if (
            reaction.reaction === `nested` ||
            reaction.reaction === `nestedThrow`
          ) {
            publish(reaction.nestedVersion)
            reach.reactions[reaction.reaction]++
          } else if (reaction.reaction === `removePeer`) {
            unsubscribers.get(reaction.peer)?.()
            unsubscribers.delete(reaction.peer)
            reach.reactions.removePeer++
          } else if (reaction.reaction === `addPeer`) {
            if (reaction.addedPeer) {
              subscribe(reaction.peer, mode === `granular`)
              reach.reactions.addPeer++
            }
            if (reaction.addPeerWrites) {
              publish(reaction.nestedVersion)
              reach.reactions.addPeerWrite++
            }
          } else if (reaction.reaction === `dispose`) {
            observer.dispose()
            reach.reactions.dispose++
          } else if (reaction.reaction === `none`) {
            reach.reactions.none++
          } else {
            // The remaining reaction is `throw`: the thrower fires below.
            reach.reactions.throw++
          }
        }
        // The reactor has fired; every thrower the model predicts fires once,
        // undefined included, and then the publication disarms, so the nested
        // publication of a `nestedThrow` throws on the outer batch only.
        reaction.fired.add(id)
        const throwersDone = [...reaction.failures.keys()].every((key) =>
          reaction.fired.has(key),
        )
        if (reaction.fired.has(reaction.reactor) && throwersDone)
          armed = undefined
        if (!reaction.failures.has(id)) return
        if (!isReactor && reaction.seedThrow !== id)
          reach.reactions.secondThrow++
        if (reaction.seedThrow === id) reach.reactions.seedThrow++
        if (reaction.failures.get(id) === undefined)
          reach.reactions.throwUndefined++
        throw reaction.failures.get(id)
      })
    } finally {
      subscribingListener = outerSubscriber
    }
    unsubscribers.set(id, unsubscribe)
  }

  let failure: { error: unknown } | undefined
  // The throwing listener's failure reaches no caller; core reports it
  // uncaught (issue #2602). Collect each report, and every other uncaught
  // failure stays collected too so the comparison rejects it.
  const queueMicrotask = globalThis.queueMicrotask.bind(globalThis)
  const uncaught: Array<unknown> = []
  const predictedFailures: Array<unknown> = []
  globalThis.queueMicrotask = (callback) =>
    queueMicrotask(() => {
      try {
        callback()
      } catch (error) {
        uncaught.push(error)
      }
    })
  try {
    for (const [checkpoint, nextCommand] of history.entries()) {
      if (nextCommand.type === `subscribe`) {
        const accepted = subscribeModel(model, mode, nextCommand.listener)
        if (accepted) {
          subscribe(nextCommand.listener)
          reach.commands.subscribe++
        }
      } else if (nextCommand.type === `unsubscribe`) {
        if (unsubscribeModel(model, nextCommand.listener)) {
          unsubscribers.get(nextCommand.listener)?.()
          unsubscribers.delete(nextCommand.listener)
          reach.commands.unsubscribe++
        }
      } else if (nextCommand.type === `dispose`) {
        if (!model.disposed) {
          disposeModel(model)
          observer.dispose()
          unsubscribers.clear()
          reach.commands.dispose++
        }
      } else if (nextCommand.type === `mountOnSeed`) {
        const before = model.sourceVersion
        const outcome = mountOnSeedModel(model, mode, nextCommand)
        if (outcome.accepted) {
          seedReaction = outcome.reacts
            ? {
                listener: nextCommand.listener,
                peer: nextCommand.peer,
                secondPeer: nextCommand.secondPeer,
                version: nextCommand.version,
                peerAdded: outcome.peerAdded,
                secondPeerAdded: outcome.secondPeerAdded,
                failure: outcome.failures[0],
                changes: nextCommand.version !== before,
                fired: false,
                wrote: false,
                setupFailure: outcome.setupFailure,
                secondPeerVersion: nextCommand.secondPeerVersion,
              }
            : undefined
          let setupThrow: { error: unknown } | undefined
          try {
            subscribe(nextCommand.listener)
          } catch (error) {
            setupThrow = { error }
          } finally {
            seedReaction = undefined
          }
          // A setup throw reaches subscribe()'s caller, and only then; it
          // is never reported uncaught (issue #2602).
          oracleAssertion(`runHistory:mountOnSeed setup outcome`, () =>
            expect(setupThrow?.error).toBe(outcome.setupFailure),
          )
          reach.commands.mountOnSeed++
          predictedFailures.push(...outcome.failures)
        }
      } else {
        const expectedOutcome = publishModel(model, mode, nextCommand)
        reach.commands.publish++
        armed =
          expectedOutcome.reactor === undefined
            ? undefined
            : {
                reactor: expectedOutcome.reactor,
                peer: expectedOutcome.peer!,
                reaction: nextCommand.reaction,
                nestedVersion: nextCommand.nestedVersion,
                addedPeer: expectedOutcome.addedPeer,
                seedThrow: expectedOutcome.seedThrow,
                addPeerWrites: nextCommand.addPeerWrites === true,
                // The model's throwing listeners, each with its own failure,
                // undefined included (issue #2602).
                failures: new Map(
                  expectedOutcome.failures.map(
                    ({ listener: thrower, failure: thrown }) =>
                      [thrower, thrown] as const,
                  ),
                ),
                fired: new Set<number>(),
                throwUndefined: nextCommand.throwUndefined,
              }
        let threw = false
        try {
          publish(nextCommand.version)
        } catch {
          threw = true
        }
        // The throwing listener's failure never reaches the writer (issue
        // #2602): the publish returns normally - a thrown `undefined`
        // failure is distinguishable from that - and the failure is
        // reported uncaught, compared once the history ends.
        oracleAssertion(`runHistory:1184`, () => expect(threw).toBe(false))
        predictedFailures.push(
          ...expectedOutcome.failures.map(({ failure: thrown }) => thrown),
        )
        armed = undefined
      }

      assertHistory(
        history,
        checkpoint,
        applyDeliveryMutant(actual, options.mutant),
        model.deliveries,
      )
      oracleAssertion(`runHistory:1194`, () =>
        expect(visibleRows(source.state)).toEqual(
          model.sourceVersion === undefined
            ? []
            : [{ key: `row`, version: model.sourceVersion }],
        ),
      )
      for (const [id, listenerModel] of model.listeners) {
        oracleAssertion(`runHistory:1200`, () =>
          expect(reconstructed.get(id)?.get(`row`)?.version).toBe(
            listenerModel.version,
          ),
        )
      }
      if (!model.disposed) {
        oracleAssertion(`runHistory:1205`, () =>
          expect(
            visibleRows(observer.getSnapshot().state ?? new Map()),
          ).toEqual(
            model.sourceVersion === undefined
              ? []
              : [{ key: `row`, version: model.sourceVersion }],
          ),
        )
      }
    }
  } catch (error) {
    failure = { error }
  } finally {
    globalThis.queueMicrotask = queueMicrotask
  }
  await finishHistory(
    [() => observer.dispose(), () => source.cleanup()],
    failure,
  )
  // After cleanup, so a missing or duplicated report cannot skip it; the
  // comparison failure is the history's primary error instead.
  if (!failure) {
    for (let index = 0; index < 5; index++) await Promise.resolve()
    oracleAssertion(`runHistory:throwing listener reports uncaught`, () =>
      expect(uncaught).toEqual(predictedFailures),
    )
  }
  return reach
}

function reactionHistory(reaction: Reaction): Array<Command> {
  return [
    { type: `subscribe`, listener: 0 },
    { type: `subscribe`, listener: 1 },
    {
      type: `publish`,
      version: 1,
      nestedVersion: 2,
      reactor: 0,
      peer: reaction === `addPeer` ? 2 : 1,
      reaction,
      secondThrower: false,
      throwUndefined: false,
      throwingSeed: false,
      addPeerWrites: false,
    },
  ]
}

// Registration delegates to runHistory's existing independent eligibility
// model and comparisons. The adapter preserves its assertion object and never
// converts setup, production, or cleanup failures into comparison verdicts.
const throwingSeedRetiresHistory = {
  // The peer an addPeer reaction subscribes throws on its deferred
  // seed: the throw reports uncaught and the record retires, so a
  // later publication reaches every surviving listener but not it
  // (decision by Kyle Mathews, GitHub KyleAMathews, 2026-12-17,
  // #2607).
  name: `a throwing deferred seed retires its record`,
  enters: [`command:publish`, `reaction:addPeer`, `reaction:seedThrow`],
  build: (generated: Array<Command>): Array<Command> => [
    { type: `subscribe` as const, listener: 0 },
    {
      type: `publish` as const,
      version: 1,
      nestedVersion: 2,
      reactor: 0,
      peer: 1,
      reaction: `addPeer` as const,
      secondThrower: false,
      throwUndefined: false,
      throwingSeed: true,
      addPeerWrites: false,
    },
    {
      type: `publish` as const,
      version: 3,
      nestedVersion: 3,
      reactor: 0,
      peer: 1,
      reaction: `none` as const,
      secondThrower: false,
      throwUndefined: false,
      throwingSeed: false,
      addPeerWrites: false,
    },
    ...generated.slice(0, 25),
  ],
}

// The reactor mounts a peer and then writes, in the same callback: the
// write's update is queued behind the peer's seed and names the peer, so a
// calm peer receives its seed and then the update.
function addPeerWriteHistory(throwingSeed: boolean): Array<Command> {
  return [
    { type: `subscribe`, listener: 0 },
    { type: `subscribe`, listener: 1 },
    {
      type: `publish`,
      version: 1,
      nestedVersion: 2,
      reactor: 0,
      peer: 2,
      reaction: `addPeer`,
      secondThrower: false,
      throwUndefined: false,
      throwingSeed,
      addPeerWrites: true,
    },
  ]
}

const addPeerWriteCalmHistory = {
  name: `a reactor writes after mounting a peer`,
  enters: [`command:publish`, `reaction:addPeer`, `reaction:addPeerWrite`],
  build: (generated: Array<Command>): Array<Command> => [
    ...addPeerWriteHistory(false),
    ...generated.slice(0, 27),
  ],
}

const addPeerWriteThrowingHistory = {
  // A write made while a rows publication is delivered is held by the
  // Collection until the observer's queue drains, so it is emitted after the
  // peer's seed has thrown: the cut-off peer is no longer a recipient.
  name: `a write from a rows delivery follows a peer cut off by its seed`,
  enters: [
    `command:publish`,
    `reaction:addPeer`,
    `reaction:seedThrow`,
    `reaction:addPeerWrite`,
  ],
  build: (generated: Array<Command>): Array<Command> => [
    ...addPeerWriteHistory(true),
    ...generated.slice(0, 27),
  ],
}

// A late subscriber's seed is delivered by a flush that starts inside
// subscribe(), outside any Collection publication. A write made there is
// emitted at once, so its update is queued behind a peer's seed and names
// the peer: when that peer's baseline throws, the update is already in line.
function mountOnSeedHistory(
  throwingSeed: boolean,
  selfThrows = false,
  secondPeerVersion: number | undefined = undefined,
): Array<Command> {
  return [
    { type: `subscribe`, listener: 0 },
    {
      type: `publish`,
      version: 1,
      nestedVersion: 1,
      reactor: 0,
      peer: 0,
      reaction: `none`,
      secondThrower: false,
      throwUndefined: false,
      throwingSeed: false,
      addPeerWrites: false,
    },
    {
      type: `mountOnSeed`,
      listener: 1,
      peer: 2,
      secondPeer: 3,
      version: 2,
      throwingSeed,
      selfThrows,
      secondPeerVersion,
    },
  ]
}

const mountOnSeedCalmHistory = {
  name: `a late subscriber mounts a peer and writes during its seed`,
  enters: [`command:mountOnSeed`],
  build: (generated: Array<Command>): Array<Command> => [
    ...mountOnSeedHistory(false),
    ...generated.slice(0, 27),
  ],
}

const retiredInFlightHistory = {
  // The peer's deferred seed throws while the write's update is queued
  // behind it: the peer is cut off and receives no further delivery,
  // including that update, queued before the throw (decision by Kyle
  // Mathews, GitHub KyleAMathews, 2026-12-22, #2607).
  name: `a peer cut off by its baseline misses the update queued before it`,
  enters: [
    `command:mountOnSeed`,
    `reaction:seedThrow`,
    `reaction:retiredInFlight`,
  ],
  build: (generated: Array<Command>): Array<Command> => [
    ...mountOnSeedHistory(true),
    ...generated.slice(0, 27),
  ],
}

const setupCutOffHistory = {
  // The listener throws during its own setup after its write: subscribe()
  // throws, and the listener is called no more, not even for the write's
  // update already queued (decision by Kyle Mathews, GitHub KyleAMathews,
  // 2026-12-22, #2607).
  name: `a listener whose setup throws misses its own queued write`,
  enters: [`command:mountOnSeed`, `reaction:setupCutOff`],
  build: (generated: Array<Command>): Array<Command> => [
    ...mountOnSeedHistory(false, true),
    ...generated.slice(0, 27),
  ],
}

const writeAfterSetupCutOffHistory = {
  // After the listener's setup throw, a peer's write in the same flush is a
  // new publication: the failed listener is not among its recipients either.
  name: `a write after a setup throw in the same flush skips the failed listener`,
  enters: [
    `command:mountOnSeed`,
    `reaction:setupCutOff`,
    `reaction:writeAfterSetupCutOff`,
  ],
  build: (generated: Array<Command>): Array<Command> => [
    ...mountOnSeedHistory(false, true, 3),
    ...generated.slice(0, 27),
  ],
}

// A peer whose deferred seed landed is seeded: a later throw of its own is an
// ordinary publication's, reported uncaught, and the peer keeps receiving.
// Only a baseline failure cuts a peer off.
const seededPeerThrowsHistory = {
  name: `a peer seeded behind a dispatch throws later as an ordinary listener`,
  enters: [`command:publish`, `reaction:addPeer`, `reaction:throw`],
  build: (generated: Array<Command>): Array<Command> => [
    { type: `subscribe` as const, listener: 0 },
    {
      type: `publish` as const,
      version: 1,
      nestedVersion: 1,
      reactor: 0,
      peer: 1,
      reaction: `addPeer` as const,
      secondThrower: false,
      throwUndefined: false,
      throwingSeed: false,
      addPeerWrites: false,
    },
    {
      type: `publish` as const,
      version: 2,
      nestedVersion: 2,
      reactor: 1,
      peer: 0,
      reaction: `throw` as const,
      secondThrower: false,
      throwUndefined: false,
      throwingSeed: false,
      addPeerWrites: false,
    },
    {
      type: `publish` as const,
      version: 3,
      nestedVersion: 3,
      reactor: 0,
      peer: 0,
      reaction: `none` as const,
      secondThrower: false,
      throwUndefined: false,
      throwingSeed: false,
      addPeerWrites: false,
    },
    ...generated.slice(0, 26),
  ],
}

const listenerReachStates = [
  `command:subscribe`,
  `command:unsubscribe`,
  `command:publish`,
  `command:dispose`,
  `command:mountOnSeed`,
  ...reactions.map((reaction) => `reaction:${reaction}`),
  `reaction:secondThrow`,
  `reaction:throwUndefined`,
  `reaction:seedThrow`,
  `reaction:addPeerWrite`,
  `reaction:retiredInFlight`,
  `reaction:setupCutOff`,
  `reaction:writeAfterSetupCutOff`,
]
// A calibration runs a production mutant of runHistory and accepts exactly the
// old rejection: an AssertionError from the eligibility ledger's comparison.
// It returns that rejection, so the caller can check its premises first.
async function mutantRejection(
  name: string,
  mutantRun: () => Promise<unknown>,
): Promise<Error | undefined> {
  try {
    await mutantRun()
  } catch (error) {
    if (error instanceof Error && error.name === `AssertionError`) return error
    throw new Error(
      `${name}: the check rejected with an error the old matcher did not accept: ${String(error)}`,
    )
  }
  return undefined
}

const joiningHistory: Array<Command> = [
  { type: `subscribe`, listener: 0 },
  {
    type: `publish`,
    version: 1,
    nestedVersion: 0,
    reactor: 0,
    peer: 1,
    reaction: `addPeer`,
    secondThrower: false,
    throwUndefined: false,
    throwingSeed: false,
    addPeerWrites: false,
  },
  {
    type: `publish`,
    version: 2,
    nestedVersion: 0,
    reactor: 0,
    peer: 0,
    reaction: `none`,
    secondThrower: false,
    throwUndefined: false,
    throwingSeed: false,
    addPeerWrites: false,
  },
]

const duplicateBootstrapHistory: Array<Command> = [
  {
    type: `publish`,
    version: 1,
    nestedVersion: 0,
    reactor: 0,
    peer: 0,
    reaction: `none`,
    secondThrower: false,
    throwUndefined: false,
    throwingSeed: false,
    addPeerWrites: false,
  },
  { type: `subscribe`, listener: 0 },
]

const versionMarginHistory: Array<Command> = [
  {
    type: `publish`,
    version: -20,
    nestedVersion: -20,
    reactor: 0,
    peer: 0,
    reaction: `none`,
    secondThrower: false,
    throwUndefined: false,
    throwingSeed: false,
    addPeerWrites: false,
  },
  { type: `subscribe`, listener: 0 },
  {
    type: `publish`,
    version: 20,
    nestedVersion: 20,
    reactor: 0,
    peer: 0,
    reaction: `nested`,
    secondThrower: false,
    throwUndefined: false,
    throwingSeed: false,
    addPeerWrites: false,
  },
  {
    type: `publish`,
    version: 20,
    nestedVersion: 20,
    reactor: 0,
    peer: 0,
    reaction: `none`,
    secondThrower: false,
    throwUndefined: false,
    throwingSeed: false,
    addPeerWrites: false,
  },
]

type CalibrationPlan = Array<Command>
type CalibrationObserve = (checkpoint: string, value: unknown) => void

// Each old calibration test runs whole as a mutant driver: its clean premise
// run, its exact reach premise, and the mutant that the ledger must reject.
function historyCalibrations(mode: `granular` | `wholesale`) {
  const calibration = (
    name: string,
    body: () => Promise<void>,
  ): {
    name: string
    law: string
    driver: (
      plan: CalibrationPlan,
      observe: CalibrationObserve,
    ) => Promise<void>
  } => ({
    name,
    law: `listener eligibility ledger`,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `listener eligibility ledger`,
        plan,
        observe,
        body,
      ),
  })
  return [
    calibration(
      `${mode} listeners joining during dispatch start with the next eligible publication`,
      async () => {
        const history = joiningHistory
        const reach = emptyReach()
        await runHistory(mode, history, { reach })
        expect(reach.reactions.addPeer).toBe(1)
        const rejection = await mutantRejection(`early peer delivery`, () =>
          runHistory(mode, history, { mutant: `earlyPeerDelivery` }),
        )
        if (rejection) rejectAt(`calibration: early peer delivery`, rejection)
      },
    ),
    calibration(
      `rejects dropped peer delivery after a throwing listener through the ${mode} production path`,
      async () => {
        const history = reactionHistory(`throw`)
        await runHistory(mode, history)
        const reach = emptyReach()
        const rejection = await mutantRejection(
          `dropped peer after throw`,
          () =>
            runHistory(mode, history, { mutant: `dropPeerAfterThrow`, reach }),
        )
        expect(reach.reactions.throw).toBe(1)
        if (rejection)
          rejectAt(`calibration: dropped peer after throw`, rejection)
      },
    ),
    ...(mode === `granular`
      ? [
          calibration(
            `rejects a duplicate granular bootstrap through the production seed path`,
            async () => {
              const history = duplicateBootstrapHistory
              await runHistory(`granular`, history)
              const rejection = await mutantRejection(
                `duplicate bootstrap`,
                () =>
                  runHistory(`granular`, history, {
                    mutant: `duplicateBootstrap`,
                  }),
              )
              if (rejection)
                rejectAt(`calibration: duplicate bootstrap`, rejection)
            },
          ),
        ]
      : []),
    calibration(
      `rejects a reentrant publication delivered out of FIFO order through the ${mode} production path`,
      async () => {
        const history = reactionHistory(`nested`)
        await runHistory(mode, history)
        const reach = emptyReach()
        const rejection = await mutantRejection(`reentrant out of order`, () =>
          runHistory(mode, history, { mutant: `reentrantOutOfOrder`, reach }),
        )
        expect(reach.reactions.nested).toBe(1)
        if (rejection)
          rejectAt(`calibration: reentrant out of order`, rejection)
      },
    ),
  ]
}

for (const [mode, id] of [
  [`granular`, `live-query-observer.granular-history`],
  [`wholesale`, `live-query-observer.wholesale-history`],
] as const) {
  oracleProperty<Array<Command>, Verdict>({
    id,
    law: {
      statement: `Listeners receive each one-row publication in eligibility order, with the established bootstrap, reentry, disposal, and first-error rules.`,
      authority: `The existing independent eligibility ledger and contract table in this file. Decisions by Kyle Mathews (GitHub KyleAMathews), #2607: 2026-12-17, a deferred baseline failure reports uncaught and retires its record; 2026-12-22, that record receives no further delivery, including an update queued before the throw, and likewise a listener whose throw during setup makes subscribe() throw.`,
      limits: `One row, keys and versions in the existing command grammar, at most one nested publication per command (a nested reaction, or a write right after an added peer); the focused owners retain hydration, multi-row layout, and framework boundaries.`,
    },
    owns: [`src/live-query-observer.ts`],
    histories: {
      arbitrary: fc.array(command, { minLength: 1, maxLength: 30 }),
      runs: 75,
      fixedSeeds: [1813, -1359260562],
      // The deferred seed is a granular path: a wholesale setup
      // suppresses listener delivery until it returns, so its history
      // only counts the state.
      states:
        mode === `granular`
          ? listenerReachStates
          : listenerReachStates.filter(
              (state) =>
                state !== `reaction:seedThrow` &&
                state !== `reaction:retiredInFlight` &&
                state !== `reaction:setupCutOff` &&
                state !== `reaction:writeAfterSetupCutOff`,
            ),
      fixed: [
        {
          name: `${mode} one-row version margins retain the no-change boundary`,
          history: versionMarginHistory,
        },
      ],
      constructed: [
        {
          name: `subscription ownership commands`,
          enters: [
            `command:subscribe`,
            `command:unsubscribe`,
            `command:dispose`,
          ],
          build: (generated) => [
            { type: `subscribe` as const, listener: 0 },
            { type: `unsubscribe` as const, listener: 0 },
            { type: `dispose` as const },
            ...generated.slice(0, 27),
          ],
        },
        ...reactions.map((reaction) => ({
          name: `${reaction} publication`,
          enters: [`command:publish`, `reaction:${reaction}`],
          build: (generated: Array<Command>) => [
            ...reactionHistory(reaction),
            ...generated.slice(0, 27),
          ],
        })),
        {
          // Two listeners throw in one publication; every throw is reported
          // uncaught, not only the first (issue #2602).
          name: `two throwing listeners publication`,
          enters: [`command:publish`, `reaction:throw`, `reaction:secondThrow`],
          build: (generated: Array<Command>) => [
            { type: `subscribe`, listener: 0 },
            { type: `subscribe`, listener: 1 },
            {
              type: `publish`,
              version: 1,
              nestedVersion: 2,
              reactor: 0,
              peer: 1,
              reaction: `throw`,
              secondThrower: true,
              throwUndefined: false,
              throwingSeed: false,
              addPeerWrites: false,
            },
            ...generated.slice(0, 26),
          ],
        },

        ...(mode === `granular` ? [throwingSeedRetiresHistory] : []),
        addPeerWriteCalmHistory,
        mountOnSeedCalmHistory,
        ...(mode === `granular`
          ? [
              addPeerWriteThrowingHistory,
              retiredInFlightHistory,
              seededPeerThrowsHistory,
              setupCutOffHistory,
              writeAfterSetupCutOffHistory,
            ]
          : []),
        {
          // A throwing listener throws undefined; the uncaught report is the
          // thrown value itself.
          name: `throwing undefined publication`,
          enters: [
            `command:publish`,
            `reaction:throw`,
            `reaction:throwUndefined`,
          ],
          build: (generated: Array<Command>) => [
            { type: `subscribe`, listener: 0 },
            {
              type: `publish`,
              version: 1,
              nestedVersion: 2,
              reactor: 0,
              peer: 0,
              reaction: `throw`,
              secondThrower: false,
              throwUndefined: true,
              throwingSeed: false,
              addPeerWrites: false,
            },
            ...generated.slice(0, 26),
          ],
        },
      ],
    },
    model: recordedAssertionJudgment,
    driver: async (history, observe) => {
      const reach = emptyReach()
      await recordAssertionJudgment(
        `listener eligibility ledger`,
        history,
        observe,
        async () => {
          await runHistory(mode, history, { reach })
        },
      )
      for (const [commandName, count] of Object.entries(reach.commands))
        if (count > 0) observe(`reach`, `command:${commandName}`)
      for (const [reaction, count] of Object.entries(reach.reactions))
        if (count > 0) observe(`reach`, `reaction:${reaction}`)
    },
    check: forwardAssertionJudgment,
    calibrations: historyCalibrations(mode),
  })
}

async function executeEveryKind() {
  const reach = emptyReach()
  for (const mode of [`granular`, `wholesale`] as const) {
    await runHistory(
      mode,
      [
        { type: `subscribe`, listener: 0 },
        { type: `unsubscribe`, listener: 0 },
        { type: `dispose` },
      ],
      { reach },
    )
    for (const reaction of reactions) {
      await runHistory(mode, reactionHistory(reaction), { reach })
    }
    await runHistory(
      mode,
      [
        { type: `subscribe`, listener: 0 },
        { type: `subscribe`, listener: 1 },
        {
          type: `publish`,
          version: 1,
          nestedVersion: 2,
          reactor: 0,
          peer: 1,
          reaction: `throw`,
          secondThrower: true,
          throwUndefined: false,
          throwingSeed: false,
          addPeerWrites: false,
        },
      ],
      { reach },
    )
    await runHistory(
      mode,
      [
        { type: `subscribe`, listener: 0 },
        {
          type: `publish`,
          version: 1,
          nestedVersion: 2,
          reactor: 0,
          peer: 0,
          reaction: `throw`,
          secondThrower: false,
          throwUndefined: true,
          throwingSeed: false,
          addPeerWrites: false,
        },
      ],
      { reach },
    )
    await runHistory(
      mode,
      [
        { type: `subscribe`, listener: 0 },
        {
          type: `publish`,
          version: 1,
          nestedVersion: 2,
          reactor: 0,
          peer: 1,
          reaction: `addPeer`,
          secondThrower: false,
          throwUndefined: false,
          throwingSeed: true,
          addPeerWrites: false,
        },
        {
          type: `publish`,
          version: 3,
          nestedVersion: 3,
          reactor: 0,
          peer: 1,
          reaction: `none`,
          secondThrower: false,
          throwUndefined: false,
          throwingSeed: false,
          addPeerWrites: false,
        },
      ],
      { reach },
    )
  }

  await runHistory(`granular`, addPeerWriteHistory(true), { reach })
  await runHistory(`granular`, mountOnSeedHistory(true), { reach })
  await runHistory(`granular`, mountOnSeedHistory(false, true), { reach })
  await runHistory(`granular`, mountOnSeedHistory(false, true, 3), { reach })
  for (const mode of [`granular`, `wholesale`] as const) {
    await runHistory(mode, addPeerWriteHistory(false), { reach })
    await runHistory(mode, mountOnSeedHistory(false), { reach })
  }

  expect(Object.values(reach.commands).every((count) => count > 0)).toBe(true)
  expect(Object.values(reach.reactions).every((count) => count > 0)).toBe(true)
}

describe(`LiveQueryObserver generated histories`, () => {
  oracleProperty({
    id: `live-query-observer.history-every-kind`,
    law: {
      statement: `Listeners receive each one-row publication in eligibility order, with the established bootstrap, reentry, disposal, and first-error rules.`,
      authority: `The existing independent eligibility ledger and contract table in this file.`,
      limits: `Fixed production histories in both modes that execute every command and reaction kind; each must be reached.`,
    },
    owns: [`src/live-query-observer.ts`],
    histories: [
      `executes every command and reaction kind in fixed production histories`,
    ],
    label: (name) => name,
    resolve: (name) => ({ name }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `listener eligibility ledger`,
        plan,
        observe,
        () => executeEveryKind(),
      ),
    check: forwardAssertionJudgment,
  })
})
