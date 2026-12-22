/**
 * This oracle owns a Supabase Collection's ownership of its table's Realtime
 * channel on a shared QueryClient, checked on the channels the provider holds
 * and on each Collection's rows after cleanup, a filter handoff or a
 * replacement. It owns `src/db.ts#supabaseCollectionOptions` and
 * `src/realtime.ts#syncTableSubscription`.
 *
 * ```ts
 * left.cleanup()
 *   // → releases only the left table's channel; the right Collection keeps its rows and later deliveries
 *   // → a foreign QueryObserver with a matching key prefix neither retains nor reopens that channel
 * createLiveQueryCollection((q) => q.from({ row: collection }).where(({ row }) => eq(row.id, 2)))
 *   // → the channel extends to both active predicates; the joined channel keeps its listeners until then
 *   // → the catch-all covers both queries, when Realtime rejects the replacement
 * createCollection(supabaseCollectionOptions({ supabase, queryClient, realtime })) // after its predecessor's cleanup
 *   // → uses its own client and Realtime option; the predecessor's channel stays retired
 * ```
 *
 * A shared QueryClient can serve two different tables. Cleaning up either
 * Collection releases its channel and leaves the other table's rows and
 * subsequent delivery intact. The two provider inputs carry the same row
 * key, so a route or ownership mix-up is visible.
 *
 * With server-side Realtime filtering enabled, adding a live query for a
 * different row extends the table's subscription to cover both active
 * predicates. A joined channel keeps its listeners during the handoff.
 * If Realtime rejects the replacement, the catch-all covers both queries.
 */
import { createLiveQueryCollection, eq } from '@tanstack/db'
import { QueryClient, QueryObserver } from '@tanstack/query-core'
import fc from 'fast-check'
import { vi } from 'vitest'
import { differs, oracleProperty, pass } from '../../db/tests/oracle-property'
import { createSupabaseEagerFixture } from './eager-receiving-driver'
import {
  createMockChannel,
  createMockFetch,
  createRealtimeUsersCollection,
  filtersFor,
} from './test.utils'

import {
  filterHistories,
  handoffCases,
  registerRealtimeFilterHandoff,
  staleStates,
} from './realtime-filter-handoff-oracle'
import type { FilterHistory } from './realtime-filter-handoff-oracle'

const sides = [`left`, `right`] as const
const foreignTimings = [`none`, `before cleanup`, `after cleanup`] as const
const histories = fc.record({
  foreignTiming: fc.constantFrom(...foreignTimings),
  retire: fc.constantFrom(...sides),
  id: fc.integer({ min: 1, max: 9 }),
  value: fc.string({ maxLength: 12 }),
  fail: fc.boolean(),
})
type History = typeof histories extends fc.Arbitrary<infer T> ? T : never
const other = (side: History[`retire`]) => (side === `left` ? `right` : `left`)

oracleProperty({
  id: `supabase.query-client-ownership`,
  owns: [
    `src/db.ts#supabaseCollectionOptions`,
    `src/realtime.ts#syncTableSubscription`,
  ],
  law: {
    statement: `Retiring one table on a shared QueryClient releases only that table's channel and leaves the peer's subsequent deliveries intact. A foreign query with a matching key prefix cannot retain or reopen the retired channel.`,
    authority: `Supabase collection table identity and Query Collection cleanup ownership.`,
    limits: `Two distinct tables and one QueryClient, controlled eager snapshots and per-change Realtime delivery. A foreign QueryObserver joins before or after cleanup. Foreign observers stay subscribed through the observation.`,
  },
  histories: {
    arbitrary: histories,
    runs: 30,
    fixedSeeds: [2376],
    states: [...sides, ...foreignTimings],
    constructed: [
      ...sides.map((retire) => ({
        name: retire,
        enters: [retire],
        build: (history: History) => ({ ...history, retire }),
      })),
      ...foreignTimings.map((foreignTiming) => ({
        name: foreignTiming,
        enters: [foreignTiming],
        build: (history: History) => ({
          ...history,
          foreignTiming,
          fail: false,
        }),
      })),
    ],
  },
  model: ({ retire, id, value }) => ({
    retired: [1],
    survivor: [0],
    rows: [
      { id, title: `${other(retire)}:${value}` },
      { id: id + 10, title: `later:${value}` },
    ],
  }),
  driver: async ({ retire, id, value, fail, foreignTiming }, observe) => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    })
    const fixtures = {
      left: createSupabaseEagerFixture(queryClient, `left`),
      right: createSupabaseEagerFixture(queryClient, `right`),
    }
    const retired = fixtures[retire]
    const survivor = fixtures[other(retire)]
    // A related-looking application key is already active at cleanup, or an
    // application observer on the old key attaches after cleanup.
    const subscribeForeign = () =>
      new QueryObserver(queryClient, {
        queryKey:
          foreignTiming === `before cleanup` ? [retire, `app`, id] : [retire],
        queryFn: async () => [],
        initialData: [],
        staleTime: Infinity,
      }).subscribe(() => {})
    let unsubscribeForeign: (() => void) | undefined
    try {
      const peerLoad = survivor.collection.preload()
      await survivor.provider.deliverSnapshot([
        { id, title: `${other(retire)}:${value}` },
      ])
      await peerLoad
      const retiredLoad = retired.collection.preload().then(
        () => true,
        () => false,
      )
      if (fail) {
        await retired.provider.fail(new Error(`Retired table read failed`))
      } else {
        await retired.provider.deliverSnapshot([
          { id, title: `${retire}:${value}` },
        ])
      }
      if ((await retiredLoad) === fail)
        throw new Error(`Unexpected target preload outcome`)
      if (foreignTiming === `before cleanup`)
        unsubscribeForeign = subscribeForeign()
      await retired.collection.cleanup()
      if (foreignTiming === `after cleanup`)
        unsubscribeForeign = subscribeForeign()
      await survivor.provider.deliverChanges(
        [{ type: `upsert`, row: { id: id + 10, title: `later:${value}` } }],
        `1`,
      )
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      observe(`reach`, retire)
      if (foreignTiming === `none` || unsubscribeForeign)
        observe(`reach`, foreignTiming)
      observe(`after peer cleanup`, {
        retired: retired.provider.releases(),
        survivor: survivor.provider.releases(),
        rows: [...survivor.collection.values()]
          .map(({ id: rowId, title }) => ({ id: rowId, title }))
          .sort((a, b) => a.id - b.id),
      })
    } finally {
      unsubscribeForeign?.()
      await Promise.all(
        Object.values(fixtures).map((fixture) => fixture.collection.cleanup()),
      )
      queryClient.clear()
    }
  },
  check: (_history, trace, expected) =>
    differs(
      `after peer cleanup`,
      `table ownership`,
      trace.find(({ checkpoint }) => checkpoint === `after peer cleanup`)
        ?.value,
      expected,
    ) ?? pass,
})

registerRealtimeFilterHandoff({
  id: `supabase.realtime-filter-handoff`,
  owns: [`src/realtime.ts#syncTableSubscription`],
  limits: `One on-demand table with up to three distinct numeric equality predicates and controlled channel statuses.`,
  histories: {
    arbitrary: filterHistories,
    runs: 25,
    fixedSeeds: [2413],
    states: [
      ...handoffCases,
      ...staleStates,
      `foreign observer between demands`,
    ],
    constructed: [
      ...handoffCases.map((scenario) => ({
        name: scenario,
        enters: [scenario],
        build: (history: FilterHistory) => ({ ...history, scenario }),
      })),
      ...([`SUBSCRIBED`, `CHANNEL_ERROR`, `CLOSED`] as const).map(
        (staleStatus) => ({
          name: `superseded ${staleStatus}`,
          enters: [`superseded ${staleStatus}`],
          build: (history: FilterHistory): FilterHistory => ({
            ...history,
            scenario: `superseded by new demand`,
            staleStatus,
          }),
        }),
      ),
      {
        name: `foreign observer between demands`,
        enters: [`foreign observer between demands`],
        build: (history: FilterHistory) => ({
          ...history,
          foreignObserver: true,
        }),
      },
    ],
  },
  driver: async (
    { firstId, distance, scenario, foreignObserver, staleStatus },
    observe,
  ) => {
    const channels: Array<ReturnType<typeof createMockChannel>> = []
    const catchAll =
      scenario === `sole catch-all connection error` ||
      scenario === `catch-all still joining`
    const { collection, supabase, queryClient } = createRealtimeUsersCollection(
      createMockFetch(),
      () => {
        const channel = createMockChannel({ autoSubscribe: false })
        channels.push(channel)
        return channel
      },
      {
        realtimeUseFilter:
          scenario === `catch-all still joining` ? undefined : !catchAll,
      },
    )
    const released: Array<number> = []
    supabase.removeChannel = ((channel: unknown) => {
      released.push(channels.findIndex((entry) => entry === channel))
      return Promise.resolve(`ok`)
    }) as typeof supabase.removeChannel
    const snapshot = () => {
      const topics = vi
        .mocked(supabase.channel)
        .mock.calls.map(([topic]) => topic)
      return {
        filters: channels.map((channel) =>
          filtersFor(channel, `INSERT`).sort(),
        ),
        released: [...released],
        healthFailures: collection.health.failureReason?.errors.length ?? 0,
        distinctTableTopics:
          topics.every((topic) =>
            String(topic).startsWith(`supabase-tanstack-db:users:`),
          ) && new Set(topics).size === topics.length,
      }
    }
    const queryFor = (id: number) =>
      createLiveQueryCollection((q) =>
        q.from({ user: collection }).where(({ user }) => eq(user.id, id)),
      )
    const first = queryFor(firstId)
    const queries = [first]
    const preload = async (query: typeof first) => {
      try {
        await query.preload()
        return true
      } catch (error) {
        observe(`demand preload failed`, String(error))
        return false
      }
    }
    let unsubscribeForeign: (() => void) | undefined
    const report = async (index: number, status: string) => {
      channels[index]?.confirmSubscribed(status)
      await Promise.resolve()
    }
    try {
      if (!(await preload(first))) return
      if (scenario !== `catch-all still joining`)
        await report(0, catchAll ? `CHANNEL_ERROR` : `SUBSCRIBED`)
      // The joined channel loses its socket: realtime-js reports the outage
      // and the adapter puts it in the Collection's health.
      if (scenario === `outage cleared on replacement`)
        await report(0, `CHANNEL_ERROR`)
      if (foreignObserver) {
        try {
          unsubscribeForeign = new QueryObserver(queryClient, {
            queryKey: [`users`, `app`, firstId],
            queryFn: async () => [],
            initialData: [],
            staleTime: Infinity,
          }).subscribe(() => {})
          observe(`reach`, `foreign observer between demands`)
        } catch (error) {
          observe(`foreign query setup failed`, String(error))
          return
        }
      }
      const second = queryFor(firstId + distance)
      queries.push(second)
      if (!(await preload(second))) return
      observe(`joining`, snapshot())
      if (channels[catchAll ? 0 : 1]?.subscribe.mock.calls.length)
        observe(`reach`, scenario)
      switch (scenario) {
        case `CHANNEL_ERROR`:
        case `failed catch-all replacement`:
          await report(1, `CHANNEL_ERROR`)
          observe(`intermediate`, snapshot())
          await report(
            2,
            scenario === `CHANNEL_ERROR` ? `SUBSCRIBED` : `CHANNEL_ERROR`,
          )
          break
        case `superseded by new demand`: {
          const third = queryFor(firstId + distance * 2)
          queries.push(third)
          if (!(await preload(third))) return
          if (channels[1]?.subscribe.mock.calls.length)
            observe(`reach`, `superseded ${staleStatus}`)
          await report(1, staleStatus)
          observe(`intermediate`, snapshot())
          await report(2, `SUBSCRIBED`)
          break
        }
        case `return to joined coverage`:
          await second.cleanup()
          await report(1, staleStatus)
          observe(`intermediate`, snapshot())
          break
        case `demand withdrawn while joining`:
          await first.cleanup()
          await second.cleanup()
          observe(`intermediate`, snapshot())
          // A stale status for a released replacement changes nothing.
          await report(2, staleStatus)
          break
        case `CLOSED`:
          await report(1, `CLOSED`)
          observe(`intermediate`, snapshot())
          break
        case `sole catch-all connection error`:
        case `catch-all still joining`:
          observe(`intermediate`, snapshot())
          await report(0, `SUBSCRIBED`)
          break
        case `join after timeout`:
          await report(1, `TIMED_OUT`)
          observe(`intermediate`, snapshot())
          await report(1, `SUBSCRIBED`)
          break
        case `SUBSCRIBED`:
        case `outage cleared on replacement`:
          observe(`intermediate`, snapshot())
          await report(1, `SUBSCRIBED`)
          break
      }
      observe(`joined`, snapshot())
    } finally {
      unsubscribeForeign?.()
      for (const query of queries.reverse()) await query.cleanup()
      await collection.cleanup()
      queryClient.clear()
    }
  },
  calibrations: [
    {
      name: `first channel released before the replacement joins`,
      law: `channel filter handoff`,
      history: { constructed: `SUBSCRIBED` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `joining`
            ? { ...entry, value: { ...(entry.value as object), released: [0] } }
            : entry,
        ),
    },
  ],
})

// After the old Collection is cleaned up, the same table may start a run on
// a new Collection. The replacement's Realtime option and client govern its
// channel. Both Collections use the same key so misplaced delivery is visible.
const replacementHistories = fc.record({
  realtime: fc.boolean(),
  id: fc.integer({ min: 1, max: 100 }),
  title: fc.string({ maxLength: 12 }),
  applicationMetadataKey: fc.option(
    fc.oneof(
      fc.string({ minLength: 1, maxLength: 12 }),
      fc.constant(`undefined`),
    ),
  ),
})
type ReplacementHistory =
  typeof replacementHistories extends fc.Arbitrary<infer T> ? T : never
const replacementState = (enabled: boolean) =>
  enabled ? `replacement enables Realtime` : `replacement disables Realtime`

oracleProperty({
  id: `supabase.realtime-owner-replacement`,
  owns: [
    `src/db.ts#supabaseCollectionOptions`,
    `src/realtime.ts#syncTableSubscription`,
  ],
  law: {
    statement: `A sequential replacement Collection uses its own Supabase client and Realtime option. Its predecessor's channel stays retired. Unrelated application observers subscribe without an error from the Collection and cannot open channels for a Collection that has opted out.`,
    authority: `Supabase collection guide, Configuration Reference (per-Collection supabase and realtime options) and one Collection per table on a QueryClient.`,
    limits: `An eager Collection completes cleanup before another Collection starts for the same table and QueryClient. Controlled snapshots and INSERT delivery, with separate Supabase clients and an optional application observer with a table-prefixed query key and application metadata.`,
  },
  histories: {
    arbitrary: replacementHistories,
    runs: 25,
    fixedSeeds: [2413],
    states: [
      replacementState(true),
      replacementState(false),
      `opted out with unrelated observer`,
      `application metadata key spelled undefined`,
    ],
    constructed: [
      ...[true, false].map((realtime) => ({
        name: replacementState(realtime),
        enters: [replacementState(realtime)],
        build: (history: ReplacementHistory) => ({ ...history, realtime }),
      })),
      {
        name: `opted out with unrelated observer`,
        enters: [`opted out with unrelated observer`],
        build: (history: ReplacementHistory): ReplacementHistory => ({
          ...history,
          realtime: false,
          applicationMetadataKey: `app:${history.title.slice(0, 8)}`,
        }),
      },
      {
        name: `opted out with metadata key named undefined`,
        enters: [
          `opted out with unrelated observer`,
          `application metadata key spelled undefined`,
        ],
        build: (history: ReplacementHistory): ReplacementHistory => ({
          ...history,
          realtime: false,
          applicationMetadataKey: `undefined`,
        }),
      },
    ],
  },
  model: ({ realtime, id, title, applicationMetadataKey }) => ({
    predecessorChannels: [1],
    predecessorRows: [],
    replacementChannels: realtime ? [0] : [],
    channelsWhileObserverActive:
      applicationMetadataKey === null ? null : realtime ? [0] : [],
    // The Collection's cache listener must not throw into an application
    // observer's subscription, whatever metadata keys that observer carries.
    applicationSubscribeError: null,
    replacementRows: realtime
      ? [
          { id, title },
          { id: id + 1, title: `live:${title}` },
        ]
      : [{ id, title }],
  }),
  driver: async ({ realtime, id, title, applicationMetadataKey }, observe) => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    })
    const predecessor = createSupabaseEagerFixture(queryClient, `replacement`)
    const replacement = createSupabaseEagerFixture(
      queryClient,
      `replacement`,
      realtime,
    )
    let unsubscribeApplication: (() => void) | undefined
    try {
      const oldLoad = predecessor.collection.preload()
      await predecessor.provider.deliverSnapshot([
        { id, title: `old:${title}` },
      ])
      await oldLoad
      await predecessor.collection.cleanup()
      const load = replacement.collection.preload()
      await replacement.provider.deliverSnapshot([{ id, title }])
      await load
      let channelsWhileObserverActive: ReadonlyArray<number> | null = null
      let applicationSubscribeError: string | null = null
      if (applicationMetadataKey !== null) {
        // Application metadata admits string keys. A key spelled "undefined"
        // must never stand in for a missing Realtime ownership marker.
        const application = new QueryObserver(queryClient, {
          queryKey: [`replacement`, `application`, id],
          queryFn: async () => [],
          initialData: [],
          staleTime: Infinity,
          meta: { [applicationMetadataKey]: true },
        })
        try {
          unsubscribeApplication = application.subscribe(() => {})
        } catch (error) {
          applicationSubscribeError = String(error)
        }
        channelsWhileObserverActive = replacement.provider.releases()
        if (
          !realtime &&
          application.getCurrentQuery().getObserversCount() === 1
        ) {
          observe(`reach`, `opted out with unrelated observer`)
          if (Object.hasOwn(application.options.meta ?? {}, `undefined`))
            observe(`reach`, `application metadata key spelled undefined`)
        }
      }
      await replacement.provider.deliverChanges(
        [{ type: `upsert`, row: { id: id + 1, title: `live:${title}` } }],
        `1`,
      )
      unsubscribeApplication?.()
      unsubscribeApplication = undefined
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      if (replacement.collection.status === `ready`)
        observe(`reach`, replacementState(realtime))
      const rows = (fixture: ReturnType<typeof createSupabaseEagerFixture>) =>
        [...fixture.collection.values()]
          .map(({ id: rowId, title: rowTitle }) => ({
            id: rowId,
            title: rowTitle,
          }))
          .sort((a, b) => a.id - b.id)
      observe(`after replacement starts`, {
        predecessorChannels: predecessor.provider.releases(),
        predecessorRows: rows(predecessor),
        replacementChannels: replacement.provider.releases(),
        channelsWhileObserverActive,
        applicationSubscribeError,
        replacementRows: rows(replacement),
      })
    } finally {
      unsubscribeApplication?.()
      await replacement.collection.cleanup()
      await predecessor.collection.cleanup()
      queryClient.clear()
    }
  },
  check: (_history, trace, expected) =>
    differs(
      `after replacement starts`,
      `replacement Realtime ownership`,
      trace.find((entry) => entry.checkpoint === `after replacement starts`)
        ?.value,
      expected,
    ) ?? pass,
})
