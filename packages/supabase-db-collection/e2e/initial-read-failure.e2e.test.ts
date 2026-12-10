import { createClient } from '@supabase/supabase-js'
import { createCollection } from '@tanstack/db'
import { QueryClient } from '@tanstack/query-core'
import { expect, inject, it, vi } from 'vitest'
import { z } from 'zod'
import { supabaseCollectionOptions } from '../src/index'
import { WAIT } from './e2e.utils'

it('releases the joined Realtime channel when the first read fails', async () => {
  // Hold the response while the real SDK joins the local Realtime server.
  // The held request is redirected to a missing table, so the failure is a real
  // PostgREST response. No subscriber cleanup occurs before the observation.
  const read = Promise.withResolvers<void>()
  const supabase = createClient(
    inject('supabaseUrl'),
    inject('supabaseAnonKey'),
    {
      auth: { persistSession: false },
      global: {
        async fetch(url, options) {
          await read.promise
          const missing = new URL(String(url))
          missing.pathname = '/rest/v1/missing_users_for_initial_read'
          return fetch(missing, options)
        },
      },
    },
  )
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  })
  const collection = createCollection(
    supabaseCollectionOptions({
      keys: ['id'],
      schema: z.object({ id: z.number() }),
      tableName: 'users',
      queryClient,
      supabase,
      syncMode: 'eager',
      realtime: true,
    }),
  )
  const load = collection.preload().then(
    () => ({ ok: true }),
    () => ({ ok: false }),
  )
  try {
    await vi.waitFor(
      () =>
        expect(
          supabase.getChannels().some((channel) => channel.state === 'joined'),
        ).toBe(true),
      WAIT,
    )
    read.resolve()
    expect(await load).toEqual({ ok: false })
    expect(collection.status).toBe('error')
    await vi.waitFor(() => expect(supabase.getChannels()).toHaveLength(0), WAIT)
  } finally {
    read.resolve()
    await collection.cleanup()
    queryClient.clear()
    await supabase.removeAllChannels()
  }
})
