import { createClient } from '@supabase/supabase-js'
import { QueryClient } from '@tanstack/query-core'
import { z } from 'zod'
import { observeEagerReload } from '../../db-adapter-conformance/tests/eager-reload-driver'
import { supabaseCollectionOptions } from '../src/index'
import { createDeferred } from '../../db/src/deferred'
import { makeChannel } from './eager-receiving-driver'
import type {
  EagerGateAdapter,
  EagerReloadAdapter,
  EagerReloadSDK,
} from '../../db-adapter-conformance/tests/eager-reload-driver'
import type { StartupRow } from '../../db-adapter-conformance/tests/persisted-startup-oracle'

const schema = z.object({ id: z.string(), value: z.number() })
let nextClient = 0

export function controlledRead() {
  let answer = createDeferred<() => Response>()
  let failures = 0
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  })
  const supabase = createClient(`http://localhost:54321`, `test-key`, {
    auth: {
      persistSession: false,
      storageKey: `supabase-reload-${nextClient++}`,
    },
    global: { fetch: async () => (await answer.promise)() },
  })
  supabase.channel = (() => {
    const channel = makeChannel()
    const subscribe = channel.subscribe
    channel.subscribe = function (callback) {
      subscribe.call(this, callback)
      this.report(`SUBSCRIBED`)
      return this
    }
    return channel
  }) as unknown as typeof supabase.channel
  supabase.removeChannel = () => Promise.resolve(`ok`)

  return {
    options(tableName: string): EagerReloadSDK[`options`] {
      // The options return type widens keys to string | number. Supabase
      // encodes the single string id as itself on every production write.
      return supabaseCollectionOptions({
        keys: [`id`],
        schema,
        supabase,
        queryClient,
        tableName,
        syncMode: `eager`,
        realtime: true,
      }) as unknown as EagerReloadSDK[`options`]
    },
    hold() {
      answer = createDeferred<() => Response>()
    },
    deliver(rows: Array<StartupRow>) {
      answer.resolve(() =>
        Response.json(rows, {
          headers: { 'content-range': `*/${rows.length}` },
        }),
      )
      return Promise.resolve()
    },
    reject(message: string) {
      answer.resolve(() => {
        failures++
        return Response.json({ message }, { status: 400 })
      })
      return Promise.resolve()
    },
    async propagate() {
      // Retiring a reload can defer the next fetch by one task. The Query
      // promise settles after SDK consumption, independently of readiness.
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      await Promise.allSettled(
        queryClient
          .getQueryCache()
          .getAll()
          .map((query) => query.promise),
      )
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    },
    terminalEntries: () => failures,
    dispose() {
      queryClient.clear()
      return Promise.resolve()
    },
  }
}

export const supabaseReloadAdapter: EagerReloadAdapter = {
  async open(initial, id) {
    const provider = controlledRead()
    await provider.deliver(initial)
    return {
      options: provider.options(id),
      async replace(rows) {
        provider.hold()
        await provider.deliver(rows)
      },
      propagate: provider.propagate,
      dispose: provider.dispose,
    }
  },
}

export const supabaseGateAdapter: EagerGateAdapter = {
  sources: [`postgrest`],
  open: () => {
    const provider = controlledRead()
    return Promise.resolve({
      ...provider,
      prepareRecovery(rows) {
        provider.hold()
        return provider.deliver(rows)
      },
      matchesFailure: (error, message) =>
        error instanceof Error && error.message === message,
    })
  },
}

/** Query's replacement is protected both by snapshot declaration and by
 * explicit omission deletes. The hostile receiving control removes both. */
export function observeSupabaseReload(
  history: Parameters<typeof observeEagerReload>[1],
  id: string,
  omitReplacement: boolean,
) {
  return observeEagerReload(
    {
      async open(initial, collectionId) {
        const sdk = await supabaseReloadAdapter.open(initial, collectionId)
        if (!omitReplacement) return sdk
        const source = sdk.options.sync.sync
        const target = history.start === `fresh` ? 1 : 2
        let run = 0
        sdk.options.sync = {
          ...sdk.options.sync,
          sync(params) {
            if (++run !== target) return source(params)
            return source({
              ...params,
              begin: (options) => params.begin({ ...options, snapshot: false }),
              write: (message) => {
                if (message.type !== `delete`) params.write(message)
              },
            })
          },
        }
        return sdk
      },
    },
    history,
    id,
  )
}
