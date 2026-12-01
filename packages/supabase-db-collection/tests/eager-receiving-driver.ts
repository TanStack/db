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
  let status: ((state: string, error?: Error) => void) | undefined
  return {
    on(
      _type: string,
      registration: Registration,
      callback: (payload: unknown) => void,
    ) {
      listeners.push({ registration: { ...registration }, callback })
      return this
    },
    subscribe(callback: (state: string, error?: Error) => void) {
      status = callback
      return this
    },
    report(state: string, error?: Error) {
      // realtime-js dispatches the status from a socket message; a callback
      // that throws there is an uncaught error, which this records as a
      // detached rejection for HEALTH-5.
      try {
        status?.(state, error)
      } catch (error) {
        void Promise.reject(error)
      }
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
/** Injected failures reported as a rejoin timeout, by the oracle's index. */
const timedOutFailures = new Set<number>()

export const supabaseEagerDriver: EagerLiveSourceDriver = {
  adapter: `Supabase`,
  // HEALTH-1, HEALTH-2, RETRY-1: realtime-js reports a lost socket or a failed
  // rejoin to the joined channel's subscribe callback as `CHANNEL_ERROR` with
  // its error, keeps the channel's bindings, and reports `SUBSCRIBED` again
  // when it rejoins. Each error is one retried attempt; the adapter reports
  // it after ready and keeps rows and channel. The rejoin precedes the next
  // delivery, so a delivery clears the reported outage.
  capabilities: new Set([`retry-policy`]),
  retryReportAfter: 1,
  // A rejoin can also time out; realtime-js then reports TIMED_OUT with no
  // error, and the adapter reports an error of its own for the attempt.
  transientVariants: [`channel error`, `timed out`],
  changeCommits: `per-change`,
  valueKinds: jsonValueKinds,
  matchesFailure: (reported, failure) =>
    reported instanceof Error &&
    (timedOutFailures.has(failure)
      ? reported.message === `Realtime channel timed out`
      : /^conformance (?:provider|transient) failure \d+$/.test(
          reported.message,
        ) && reported.message.endsWith(` ${failure}`)),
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
  // The oracle numbers injected failures from zero in every history.
  timedOutFailures.clear()
  const channels: Array<{
    channel: ReturnType<typeof makeChannel>
    releases: number
  }> = []
  // Whether the socket is down: the next delivery first reports the rejoin.
  let errored = false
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
    // The join and the first read race in production; here the join wins,
    // so a failure before ready reaches a joined channel (RETRY-1).
    queueMicrotask(() => channel.report(`SUBSCRIBED`))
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
      deliverSnapshot: (rows) =>
        deliver(
          Response.json(rows.map(toSqlRow), {
            headers: { 'content-range': `*/${rows.length}` },
          }),
        ),
      fail: (error) =>
        deliver(Response.json({ message: error.message }, { status: 400 })),
      // A failed attempt is what realtime-js reports to the open channels on
      // a socket loss or failed rejoin: `CHANNEL_ERROR` with the error.
      // Bindings stay attached, as realtime-js keeps them.
      transientFailure: (error, variant) => {
        errored = true
        const index = Number(error.message.split(` `).at(-1))
        if (variant === 1) timedOutFailures.add(index)
        else timedOutFailures.delete(index)
        for (const { channel, releases } of channels)
          if (releases === 0)
            if (variant === 1) channel.report(`TIMED_OUT`)
            else channel.report(`CHANNEL_ERROR`, error)
      },
      deliverChanges(changes) {
        for (const { channel, releases } of channels) {
          if (releases !== 0) continue
          // realtime-js rejoins before it can deliver again.
          if (errored) channel.report(`SUBSCRIBED`)
          for (const change of changes) {
            const event = change.type === `delete` ? `DELETE` : `INSERT`
            const payload =
              change.type === `delete`
                ? { old: { id: change.id } }
                : { new: toSqlRow(change.row) }
            channel.deliver(event, payload)
          }
        }
        errored = false
      },
    },
    dispose: () => queryClient.clear(),
  }
}
