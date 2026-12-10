/** The provider evaluates only the PostgREST requests in the shared grammar.
 * It records the rows delivered over HTTP, never the expected saved demand.
 */
import { createClient } from '@supabase/supabase-js'
import { createCollection } from '@tanstack/db'
import { QueryClient } from '@tanstack/query-core'
import { z } from 'zod'
import { persistedCollectionOptions } from '../../db-sqlite-persistence-core/src'
import { supabaseCollectionOptions } from '../src/index'
import { createDeferred } from '../../db/src/deferred'
import { makeChannel } from './eager-receiving-driver'
import type { CollectionConfig } from '@tanstack/db'
import type {
  DemandReceivingFactory,
  DemandRow,
} from '../../db-adapter-conformance/tests/persisted-demand-receiving-types'

const schema = z.object({
  id: z.string(),
  group: z.string(),
  rank: z.number(),
  value: z.string(),
})

function page(rows: ReadonlyArray<DemandRow>, url: URL) {
  const { searchParams } = url
  const predicates: Array<(row: DemandRow) => boolean> = []
  for (const [column, value] of searchParams) {
    if ([`select`, `order`, `offset`, `limit`].includes(column)) continue
    const match = /^(eq|gt|gte|lt|lte)\.(.*)$/.exec(value)
    if (!match || (column !== `group` && column !== `rank`))
      throw new Error(`Unsupported PostgREST demand filter: ${column}=${value}`)
    const [, op, encoded] = match
    const operand = encoded!.replace(/^"(.*)"$/, `$1`)
    predicates.push((row) => {
      const right = column === `rank` ? Number(operand) : operand
      const left = row[column]
      switch (op) {
        case `eq`:
          return left === right
        case `gt`:
          return left > right
        case `gte`:
          return left >= right
        case `lt`:
          return left < right
        case `lte`:
          return left <= right
      }
      throw new Error(`Unsupported operator ${op}`)
    })
  }
  const order = searchParams.get(`order`)
  if (
    order &&
    !/^rank\.asc(?:\.nullsfirst|\.nullslast)?(?:,id\.asc)?$/.test(order)
  )
    throw new Error(`Unsupported PostgREST demand order: ${order}`)
  const matched = rows.filter((row) => predicates.every((test) => test(row)))
  matched.sort(
    (a, b) =>
      (order ? a.rank - b.rank : 0) || (a.id < b.id ? -1 : Number(a.id > b.id)),
  )
  const offset = Number(searchParams.get(`offset`) ?? 0)
  const limit = searchParams.get(`limit`)
  return {
    rows: matched.slice(
      offset,
      limit === null ? undefined : offset + Number(limit),
    ),
    total: matched.length,
  }
}

let nextClient = 0
export const supabasePersistedDemandSource: DemandReceivingFactory = async (
  input,
) => {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
    },
  })
  let responseGate = createDeferred<void>()
  let rows: ReadonlyArray<DemandRow> = []
  let answered = false
  let refusing = false
  let requests = 0
  let providerFailure: unknown
  const supabase = createClient(`http://localhost:54321`, `test-key`, {
    auth: {
      persistSession: false,
      storageKey: `supabase-demand-${nextClient++}`,
    },
    global: {
      async fetch(resource) {
        requests++
        await responseGate.promise
        if (refusing)
          return Response.json(
            { message: `Receiving backend offline` },
            { status: 400 },
          )
        try {
          const response = page(rows, new URL(String(resource)))
          input.events.push({
            type: `rows`,
            rows: response.rows.map((row) => [row.id, { ...row }] as const),
          })
          return Response.json(response.rows, {
            headers: { 'content-range': `*/${response.total}` },
          })
        } catch (error) {
          providerFailure = error
          return Response.json({ message: String(error) }, { status: 400 })
        }
      },
    },
  })
  const joined = new Set<ReturnType<typeof makeChannel>>()
  if (input.realtime) {
    supabase.channel = (() => {
      const channel = makeChannel()
      queueMicrotask(() => {
        joined.add(channel)
        channel.report(`SUBSCRIBED`)
      })
      return channel
    }) as unknown as typeof supabase.channel
    supabase.removeChannel = ((channel: unknown) => {
      joined.delete(channel as ReturnType<typeof makeChannel>)
      return Promise.resolve(`ok`)
    }) as typeof supabase.removeChannel
  }
  const options = supabaseCollectionOptions({
    tableName: input.id,
    keys: [`id`],
    schema,
    supabase,
    queryClient: client,
    syncMode: `on-demand`,
    realtime: input.realtime,
  }) as unknown as CollectionConfig<DemandRow, string>
  // Single string ids are preserved by the Supabase collection key encoder.
  const persisted = persistedCollectionOptions({
    ...options,
    sync: input.wrapSync(options.sync),
    persistence: input.persistence,
    initialRender: {
      strategy: `network-first`,
      networkTimeoutMs: input.waitMs,
    },
  })
  const collection = createCollection({
    ...persisted,
    sync: input.wrapPersistedSync(persisted.sync),
  })
  async function barrier() {
    if (!answered) return
    let previous = -1
    while (previous !== requests) {
      previous = requests
      await Promise.allSettled(
        client
          .getQueryCache()
          .getAll()
          .map((query) => query.promise),
      )
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    }
    if (providerFailure) throw providerFailure
  }
  return {
    collection,
    async answer(next) {
      answered = true
      rows = next
      refusing = false
      responseGate.resolve()
    },
    async reject() {
      answered = true
      refusing = true
      responseGate.resolve()
    },
    deliverRealtime(event, row) {
      // The source fact comes from the incoming event, before the adapter
      // decides whether it will write the row.
      input.events.push({ type: `rows`, rows: [[row.id, { ...row }]] })
      let delivered = false
      for (const channel of joined) {
        if (channel.registrations().some((entry) => entry.event === event)) {
          channel.deliver(event, { new: { ...row } })
          delivered = true
        }
      }
      return delivered
    },
    requests: () => requests,
    barrier,
    async hold() {
      await barrier()
      answered = false
      responseGate = createDeferred<void>()
    },
    async dispose() {
      refusing = true
      responseGate.resolve()
      client.clear()
    },
  }
}
