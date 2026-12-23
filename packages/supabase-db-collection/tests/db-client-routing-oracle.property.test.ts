/**
 * This oracle owns how a Supabase Collection descriptor materializes through a
 * DbClient and how its sync run holds and releases resources, checked on the
 * rows, keys and QueryClient observers and mounts when ready and after
 * cleanup. It owns `src/db.ts#supabaseCollectionOptions`.
 *
 * ```ts
 * new DbClient({ queryClient }).collection(collectionOptions(supabaseCollectionOptions(config))).preload()
 *   // → reads through the DbClient's QueryClient; with none, the configured queryClient or a server default
 *   // → every row, converted by `parse` and keyed by `keys`, also when the provider caps its pages
 * queryOnce((q) => q.from({ row: collection }).orderBy(({ row }) => row.title))
 *   // → rows in the Collection's defaultStringCollation order
 * db.cleanup()          // → releases the run's Realtime channel, cache observer and QueryClient mount
 * collection.preload()  // → rejects with the cause and releases the run's mount and subscriptions, when synchronous startup fails
 * ```
 *
 * A descriptor reads through its DbClient's QueryClient dependency. With no
 * dependency the configured client or the server default can serve the run.
 * Cleaning up the DbClient releases the observers and Realtime channel that
 * the run created. Row conversion applies through every materialization route.
 * A query over the eager snapshot inherits the Collection's string collation.
 */
import { createClient } from '@supabase/supabase-js'
import {
  DbClient,
  collectionOptions,
  createCollection,
  queryOnce,
} from '@tanstack/db'
import { QueryClient } from '@tanstack/query-core'
import fc from 'fast-check'
import { vi } from 'vitest'
import { z } from 'zod'
import { differs, oracleProperty, pass } from '../../db/tests/oracle-property'
import { registerStartupResourceOracle } from '../../query-db-collection/tests/startup-resources-oracle'
import { supabaseCollectionOptions } from '../src/index'
import { createMockChannel, usersSchema } from './test.utils'

registerStartupResourceOracle({
  id: `supabase.startup-resources`,
  owns: [`src/db.ts#supabaseCollectionOptions`],
  create: (queryClient, id) => {
    const supabase = createClient(`http://localhost:54321`, `test-key`, {
      auth: { persistSession: false },
      global: {
        fetch: async () =>
          Response.json(
            [{ id, name: `User`, email: `user@test.com`, active: true }],
            { headers: { 'content-range': `0-0/1` } },
          ),
      },
    })
    supabase.channel = (() =>
      createMockChannel()) as unknown as typeof supabase.channel
    supabase.removeChannel = () => Promise.resolve(`ok`)
    return createCollection(
      supabaseCollectionOptions({
        tableName: `users`,
        keys: [`id`],
        schema: usersSchema,
        supabase,
        queryClient,
        realtime: true,
        syncMode: `eager`,
      }),
    )
  },
})

const routes = [`dependency`, `configured`, `server default`] as const
const arbitrary = fc.record({
  route: fc.constantFrom(...routes),
  realtime: fc.boolean(),
  parseTitle: fc.boolean(),
  compositeKey: fc.boolean(),
  serverCap: fc.boolean(),
  customCollation: fc.boolean(),
  id: fc.integer({ min: 1, max: 100 }),
  title: fc.string({ maxLength: 12 }),
})
type History = typeof arbitrary extends fc.Arbitrary<infer T> ? T : never
const schema = z.object({ id: z.number(), title: z.string() })
const snapshotRows = (id: number, title: string) => [
  { id, title: `first:${title}` },
  { id: id + 1, title: `second:${title}` },
]

oracleProperty({
  id: `supabase.db-client-routing`,
  owns: [`src/db.ts#supabaseCollectionOptions`],
  law: {
    statement: `A DbClient materializes the collection with its QueryClient dependency when supplied, the option's client when configured, or a server default. Its snapshot uses the configured row conversion and Collection keys. A capped provider still yields every row. A query inherits the Collection's collation. The sync run holds one mount of the selected client. Cleanup releases the run's channel, cache observation, and mount.`,
    authority: `Supabase Collection guide, Configuration Reference, Use with DbClient, and Composite keys. Query Collection cleanup releases its observer and its QueryClient mount (startup-resources oracle law).`,
    limits: `One eager Collection descriptor and controlled PostgREST and Realtime in Node. This observes the two supplied QueryClients and provider activity when the default is used.`,
  },
  histories: {
    arbitrary,
    runs: 25,
    fixedSeeds: [2413],
    states: [
      ...routes,
      `parsed snapshot`,
      `composite key`,
      `provider cap`,
      `custom collation`,
    ],
    constructed: [
      ...routes.map((route) => ({
        name: route,
        enters: [route],
        build: (history: History) => ({ ...history, route }),
      })),
      {
        name: `parsed snapshot`,
        enters: [`parsed snapshot`],
        build: (history: History) => ({ ...history, parseTitle: true }),
      },
      {
        name: `composite key`,
        enters: [`composite key`],
        build: (history: History) => ({ ...history, compositeKey: true }),
      },
      {
        name: `provider cap`,
        enters: [`provider cap`],
        build: (history: History) => ({ ...history, serverCap: true }),
      },
      {
        name: `custom collation`,
        enters: [`custom collation`],
        build: (history: History) => ({ ...history, customCollation: true }),
      },
    ],
  },
  // A run has one read, one active observer, and one mount on the selected
  // cache. A Realtime-enabled run acquires one channel and releases it at
  // cleanup, which also releases the observer and the mount.
  model: ({
    route,
    realtime,
    parseTitle,
    compositeKey,
    customCollation,
    id,
    title,
  }) => {
    const rows = snapshotRows(id, title).map((row) => ({
      ...row,
      title: parseTitle ? `decoded:${row.title}` : row.title,
    }))
    return {
      ready: {
        dependency: Number(route === `dependency`),
        configured: Number(route === `configured`),
        mounts: {
          dependency: Number(route === `dependency`),
          configured: Number(route === `configured`),
        },
        channels: Number(realtime),
        requests: [`/rest/v1/routed_rows`],
        rows,
        keys: rows
          .map((row) =>
            compositeKey
              ? JSON.stringify([String(row.id), row.title])
              : String(row.id),
          )
          .sort(),
        status: `ready`,
      },
      // The second title is longer in every generated snapshot.
      orderedIds: customCollation ? [id + 1, id] : undefined,
      cleaned: {
        dependency: 0,
        configured: 0,
        mounts: { dependency: 0, configured: 0 },
        releases: realtime ? [0] : [],
        rows: [],
        status: `cleaned-up`,
      },
    }
  },
  driver: async (
    {
      route,
      realtime,
      parseTitle,
      compositeKey,
      serverCap,
      customCollation,
      id,
      title,
    },
    observe,
  ) => {
    const newQueryClient = () =>
      new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const dependency = newQueryClient()
    const configured = newQueryClient()
    // Observe each supplied client's public mount API without changing it.
    // The net count is the surviving focus and online lease of the run.
    const mountSpies = {
      dependency: [
        vi.spyOn(dependency, `mount`),
        vi.spyOn(dependency, `unmount`),
      ],
      configured: [
        vi.spyOn(configured, `mount`),
        vi.spyOn(configured, `unmount`),
      ],
    } as const
    const extraMounts = () => ({
      dependency:
        mountSpies.dependency[0].mock.calls.length -
        mountSpies.dependency[1].mock.calls.length,
      configured:
        mountSpies.configured[0].mock.calls.length -
        mountSpies.configured[1].mock.calls.length,
    })
    const db = new DbClient(
      route === `dependency` ? { queryClient: dependency } : {},
    )
    const requests: Array<string> = []
    const snapshots = snapshotRows(id, title)
    // Assigned inside the fetch closure, which control flow cannot see.
    let paged = false as boolean
    const channels: Array<ReturnType<typeof createMockChannel>> = []
    const releases: Array<number> = []
    const supabase = createClient(`http://localhost:54321`, `test-key`, {
      auth: { persistSession: false },
      global: {
        fetch: async (resource) => {
          const url = new URL(
            resource instanceof Request ? resource.url : resource,
          )
          requests.push(url.pathname)
          const offset = Number(url.searchParams.get(`offset`))
          paged ||= offset > 0
          // A provider is free to change the implicit order between requests.
          // The initial unordered read sees the reversed order, so continuing
          // with an unordered offset would repeat a row.
          const rows =
            serverCap && !url.searchParams.has(`order`) && !offset
              ? [...snapshots].reverse()
              : snapshots
          const limit = serverCap ? 1 : rows.length
          const page = rows.slice(offset, offset + limit)
          return Response.json(page, {
            headers: {
              'content-range': `${offset}-${offset + page.length - 1}/${rows.length}`,
            },
          })
        },
      },
    })
    supabase.channel = (() => {
      const channel = createMockChannel()
      channels.push(channel)
      return channel
    }) as unknown as typeof supabase.channel
    supabase.removeChannel = ((channel: unknown) => {
      releases.push(channels.findIndex((entry) => entry === channel))
      return Promise.resolve(`ok`)
    }) as typeof supabase.removeChannel

    const observerCounts = () => {
      const active = (queryClient: QueryClient) =>
        queryClient
          .getQueryCache()
          .findAll({ queryKey: [`routed_rows`] })
          .reduce((total, query) => total + query.getObserversCount(), 0)
      return { dependency: active(dependency), configured: active(configured) }
    }
    try {
      const collection = db.collection(
        collectionOptions(
          supabaseCollectionOptions({
            tableName: `routed_rows`,
            keys: compositeKey ? [`id`, `title`] : [`id`],
            schema,
            supabase,
            syncMode: `eager`,
            realtime,
            parse: parseTitle
              ? { title: (wireValue) => `decoded:${String(wireValue)}` }
              : undefined,
            defaultStringCollation: customCollation
              ? { stringSort: `custom`, compare: (a, b) => b.length - a.length }
              : undefined,
            queryClient: route === `server default` ? undefined : configured,
          }),
        ),
      )
      const rows = () =>
        [...collection.values()]
          .map(({ id, title }) => ({ id, title }))
          .sort((a, b) => a.id - b.id)
      const preload = collection.preload()
      void preload.catch(() => undefined)
      // With local fetch and an unpersisted eager run, the provider has
      // received the request by the end of this event-loop turn.
      await new Promise<void>((resolve) => setImmediate(resolve))
      if (requests.length === 0) {
        observe(`collection failure`, `eager startup issued no request`)
        return
      }
      await preload
      observe(`reach`, route)
      if (parseTitle && requests.length > 0) observe(`reach`, `parsed snapshot`)
      if (compositeKey && collection.size > 0) observe(`reach`, `composite key`)
      if (serverCap && paged) observe(`reach`, `provider cap`)
      observe(`ready`, {
        ...observerCounts(),
        mounts: extraMounts(),
        channels: channels.length,
        requests: [...new Set(requests)],
        rows: rows(),
        keys: [...collection.keys()].sort(),
        status: collection.status,
      })
      // Read the eager snapshot after capturing cache ownership. The default
      // locale order would place the shorter title first.
      if (customCollation) {
        const orderedRows = await queryOnce((q) =>
          q
            .from({ row: collection })
            .orderBy(({ row }) => row.title)
            .limit(2),
        )
        observe(`reach`, `custom collation`)
        observe(
          `ordered snapshot`,
          orderedRows.map((row) => row.id),
        )
      }
      await db.cleanup()
      observe(`cleaned`, {
        ...observerCounts(),
        mounts: extraMounts(),
        releases: [...releases],
        rows: rows(),
        status: collection.status,
      })
    } catch (error) {
      observe(`collection failure`, String(error))
    } finally {
      await db.cleanup()
      dependency.clear()
      configured.clear()
    }
  },
  check: (_history, trace, expected) => {
    const failure = trace.find(
      (entry) => entry.checkpoint === `collection failure`,
    )
    if (failure)
      return (
        differs(
          failure.checkpoint,
          `descriptor routing`,
          failure.value,
          null,
        ) ?? pass
      )
    for (const checkpoint of [`ready`, `cleaned`] as const) {
      const problem = differs(
        checkpoint,
        `descriptor routing`,
        trace.find((entry) => entry.checkpoint === checkpoint)?.value,
        expected[checkpoint],
      )
      if (problem) return problem
    }
    const order = differs(
      `ordered snapshot`,
      `configured string collation`,
      trace.find((entry) => entry.checkpoint === `ordered snapshot`)?.value,
      expected.orderedIds,
    )
    if (order) return order
    return pass
  },
})
