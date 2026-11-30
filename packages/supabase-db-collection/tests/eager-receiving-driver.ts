import { createClient } from '@supabase/supabase-js'
import { createCollection } from '@tanstack/db'
import { QueryClient } from '@tanstack/query-core'
import { z } from 'zod'
import {
  conformanceKey,
  fromSqlRow,
  observedView,
  toSqlRow,
} from '../../db-adapter-conformance/src/observed-view'
import { supabaseCollectionOptions } from '../src/index'
import { jsonValueKinds } from '../../db-adapter-conformance/src'
import type {
  EagerLiveSourceDriver,
  EagerLiveSourceFixture,
} from '../../db-adapter-conformance/src'

type Event = `INSERT` | `UPDATE` | `DELETE`
type Registration = {
  event: Event
  schema: string
  table: string
  filter?: string
}

export function makeChannel() {
  const listeners: Array<{
    registration: Registration
    callback: (payload: unknown) => void
  }> = []
  let status: ((state: string) => void) | undefined
  return {
    on(
      _type: string,
      registration: Registration,
      callback: (payload: unknown) => void,
    ) {
      listeners.push({ registration: { ...registration }, callback })
      return this
    },
    subscribe(callback: (state: string) => void) {
      status = callback
      return this
    },
    report(state: string) {
      status?.(state)
    },
    registrations: () => listeners.map(({ registration }) => registration),
    deliver(event: Event, payload: unknown) {
      for (const { registration, callback } of listeners) {
        if (registration.event === event && registration.filter === undefined)
          callback(payload)
      }
    },
  }
}

const schema = z.object({
  id: z.number(),
  title: z.string(),
  note: z.string().nullable(),
  value: z.unknown().optional(),
})

let nextClient = 0

export const supabaseEagerDriver: EagerLiveSourceDriver = {
  adapter: `Supabase`,
  // RECON-1: realtime-js reports a lost socket to the channel's subscribe
  // callback as `CHANNEL_ERROR`, keeps the channel's bindings, and rejoins when
  // the socket returns, reporting `SUBSCRIBED` again. The adapter must keep
  // its channel and rows across that pair, so later deliveries still apply.
  capabilities: new Set([`transport-reconnect`]),
  changeCommits: `per-change`,
  valueKinds: jsonValueKinds,
  matchesFailure: (reported, failure) =>
    reported instanceof Error &&
    reported.message === `conformance provider failure ${failure}`,
  // Query Collection's public failure path also emits this diagnostic.
  declaredDiagnostic: (level, [message, error]) =>
    level === `error` &&
    message === `[QueryCollection] Error observing query rows:` &&
    error instanceof Error &&
    /^conformance provider failure \d+$/.test(error.message),
  create: () => createSupabaseEagerFixture(),
}

export function createSupabaseEagerFixture(
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  }),
  tableName = `rows`,
  realtime = true,
): EagerLiveSourceFixture {
  const channels: Array<{
    channel: ReturnType<typeof makeChannel>
    releases: number
  }> = []
  let respond: ((response: Response) => void) | undefined
  const supabase = createClient(`http://localhost:54321`, `test-key`, {
    auth: {
      persistSession: false,
      storageKey: `supabase-eager-${nextClient++}`,
    },
    global: {
      fetch: (_url, options) =>
        new Promise<Response>((resolve, reject) => {
          respond = resolve
          const signal = options?.signal
          signal?.addEventListener(
            `abort`,
            () => {
              if (respond === resolve) respond = undefined
              reject(signal.reason)
            },
            { once: true },
          )
        }),
    },
  })
  supabase.channel = (() => {
    const channel = makeChannel()
    channels.push({ channel, releases: 0 })
    return channel
  }) as unknown as typeof supabase.channel
  supabase.removeChannel = ((channel: unknown) => {
    const owned = channels.find((entry) => entry.channel === channel)
    if (!owned) throw new Error(`Supabase removed an unknown channel`)
    owned.releases++
    owned.channel.report(`CLOSED`)
    return Promise.resolve(`ok`)
  }) as typeof supabase.removeChannel
  const collection = createCollection(
    supabaseCollectionOptions({
      tableName,
      keys: [`id`],
      schema,
      supabase,
      queryClient,
      realtime,
      syncMode: `eager`,
    }),
  )

  async function deliver(response: Response) {
    for (let turn = 0; respond === undefined && turn < 20; turn++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    }
    const resolve = respond
    if (!resolve) throw new Error(`No pending PostgREST read`)
    respond = undefined
    resolve(response)
  }

  return {
    collection: observedView(collection, {
      row: fromSqlRow,
      key: conformanceKey,
    }),
    provider: {
      releases: () => channels.map(({ releases }) => releases),
      deliverSnapshot: (rows) => {
        for (const { channel, releases } of channels)
          if (releases === 0) channel.report(`SUBSCRIBED`)
        return deliver(
          Response.json(rows.map(toSqlRow), {
            headers: { 'content-range': `*/${rows.length}` },
          }),
        )
      },
      fail: (error) =>
        deliver(Response.json({ message: error.message }, { status: 400 })),
      // The transport pair reports what realtime-js reports to the open
      // channels: the socket loss as `CHANNEL_ERROR`, the rejoin as
      // `SUBSCRIBED`. Bindings stay attached, as realtime-js keeps them.
      disconnect: () => {
        for (const { channel, releases } of channels)
          if (releases === 0) channel.report(`CHANNEL_ERROR`)
      },
      reconnect: () => {
        for (const { channel, releases } of channels)
          if (releases === 0) channel.report(`SUBSCRIBED`)
      },
      deliverChanges(changes) {
        for (const { channel, releases } of channels) {
          if (releases !== 0) continue
          for (const change of changes) {
            const event = change.type === `delete` ? `DELETE` : `INSERT`
            const payload =
              change.type === `delete`
                ? { old: { id: change.id } }
                : { new: toSqlRow(change.row) }
            channel.deliver(event, payload)
          }
        }
      },
    },
    dispose: () => queryClient.clear(),
  }
}
