import { createClient } from '@supabase/supabase-js'
import { createCollection } from '@tanstack/db'
import { QueryClient } from '@tanstack/query-core'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { z } from 'zod'
import { supabaseCollectionOptions } from '../src/index'
import {
  SUPABASE_KEY,
  SUPABASE_URL,
  createMockChannel,
  emit,
} from './test.utils'
import type { MockChannel } from './test.utils'

const eventsSchema = z.object({
  id: z.bigint(),
  title: z.string(),
  startsAt: z.date(),
  endsAt: z.date().nullable(),
  tags: z.set(z.string()),
})

// What PostgREST and Realtime send for the schema above: a bigint is a JSON
// number, a timestamptz an ISO string and a text[] a JSON array.
type EventRecord = {
  id: number
  title: string
  startsAt: string
  endsAt: string | null
  tags: Array<string>
}

const START = '2024-05-06T07:08:09.123+00:00'
const END = '2024-05-07T07:08:09.123+00:00'

const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

const json = (body: unknown, contentRange?: string) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      'content-type': 'application/json',
      ...(contentRange ? { 'content-range': contentRange } : {}),
    },
  })

/** A PostgREST stand-in holding `rows`, recording the write requests it gets. */
function makeServer(rows: Array<EventRecord>) {
  const writes: Array<{ method: string; search: string; body: unknown }> = []
  const fetchMock = vi.fn<typeof fetch>().mockImplementation((input, init) => {
    const method = init?.method ?? 'GET'
    if (method === 'GET') {
      return Promise.resolve(json(rows, `0-${rows.length - 1}/${rows.length}`))
    }
    const body = JSON.parse(String(init?.body ?? '{}'))
    const search = new URL(String(input)).searchParams
    writes.push({ method, search: new URL(String(input)).search, body })
    if (method === 'PATCH') {
      const id = Number(search.get('id')?.slice(3))
      const row = rows.find((record) => record.id === id)
      if (!row) throw new Error(`Unknown row ${id}`)
      Object.assign(row, body)
      return Promise.resolve(json(row))
    }
    // POST returns the stored row, as `Prefer: return=representation`
    // asks: bigints as JSON numbers, with a column the server filled in.
    return Promise.resolve(
      json({ ...body, id: Number(body.id ?? 1), endsAt: body.endsAt ?? null }),
    )
  })
  return { fetchMock, writes }
}

function makeEvents(
  rows: Array<EventRecord>,
  { realtime = false }: { realtime?: boolean } = {},
) {
  const server = makeServer(rows)
  const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
    global: { fetch: server.fetchMock },
  })
  const channel: MockChannel = createMockChannel()
  if (realtime) {
    supabase.channel = vi.fn(
      () => channel,
    ) as unknown as typeof supabase.channel
    supabase.removeChannel = vi.fn() as unknown as typeof supabase.removeChannel
  }
  const collection = createCollection(
    supabaseCollectionOptions({
      tableName: 'events',
      keys: ['id'],
      schema: eventsSchema,
      supabase,
      queryClient: new QueryClient(),
      syncMode: 'eager',
      realtime,
      parse: {
        id: (value) => BigInt(value as number),
        startsAt: (value) => new Date(value as string),
        endsAt: (value) => new Date(value as string),
        tags: (value) => new Set(value as Array<string>),
      },
      serialize: {
        id: (value) => value.toString(),
        startsAt: (value) => value.toISOString(),
        endsAt: (value) => value.toISOString(),
        // A Set would serialize to `{}`.
        tags: (value) => [...value],
      },
    }),
  )
  cleanups.push(() => collection.cleanup())
  return { collection, channel, ...server }
}

describe('parse and serialize', () => {
  test('rows read from PostgREST are parsed into the schema types', async () => {
    const { collection } = makeEvents([
      {
        id: 7,
        title: 'Launch',
        startsAt: START,
        endsAt: END,
        tags: ['a', 'b'],
      },
    ])
    await collection.preload()

    expect(collection.get('7')).toMatchObject({
      id: 7n,
      title: 'Launch',
      startsAt: new Date(START),
      endsAt: new Date(END),
      tags: new Set(['a', 'b']),
    })
  })

  test('null columns are not passed to parse', async () => {
    const { collection } = makeEvents([
      { id: 7, title: 'Open ended', startsAt: START, endsAt: null, tags: [] },
    ])
    await collection.preload()

    expect(collection.get('7')?.endsAt).toBeNull()
  })

  test('columns without a conversion are left as received', async () => {
    const { collection } = makeEvents([
      { id: 7, title: 'Launch', startsAt: START, endsAt: null, tags: [] },
    ])
    await collection.preload()

    expect(collection.get('7')?.title).toBe('Launch')
  })

  test('an insert sends serialized columns and stores the parsed server row', async () => {
    const { collection, writes } = makeEvents([])
    await collection.preload()

    const tx = collection.insert({
      id: 42n,
      title: 'Insert',
      startsAt: new Date(START),
      endsAt: null,
      tags: new Set(['x', 'y']),
    })
    await tx.when('settled')

    expect(writes).toEqual([
      {
        method: 'POST',
        search: '',
        body: {
          id: '42',
          title: 'Insert',
          startsAt: '2024-05-06T07:08:09.123Z',
          endsAt: null,
          tags: ['x', 'y'],
        },
      },
    ])
    expect(collection.get('42')).toMatchObject({
      title: 'Insert',
      startsAt: new Date(START),
      tags: new Set(['x', 'y']),
    })
  })

  test('an update matches the row by its serialized key and sends serialized columns', async () => {
    const { collection, writes } = makeEvents([
      {
        id: 7,
        title: 'Launch',
        startsAt: START,
        endsAt: END,
        tags: ['a', 'b'],
      },
    ])
    await collection.preload()

    const tx = collection.update('7', (draft) => {
      draft.title = 'Relaunch'
      draft.tags = new Set(['updated'])
    })
    await tx.when('settled')

    expect(writes).toEqual([
      {
        method: 'PATCH',
        search: '?id=eq.7',
        body: {
          title: 'Relaunch',
          tags: ['updated'],
        },
      },
    ])
    expect(collection.get('7')?.title).toBe('Relaunch')
  })

  test('a delete matches the row by its serialized key', async () => {
    const { collection, writes } = makeEvents([
      { id: 7, title: 'Launch', startsAt: START, endsAt: null, tags: [] },
    ])
    await collection.preload()

    const tx = collection.delete('7')
    await tx.when('settled')

    expect(writes).toMatchObject([{ method: 'DELETE', search: '?id=eq.7' }])
    expect(collection.has('7')).toBe(false)
  })

  describe('realtime', () => {
    const attached = async (rows: Array<EventRecord> = []) => {
      const events = makeEvents(rows, { realtime: true })
      await events.collection.preload()
      await vi.waitFor(() => expect(events.channel.on).toHaveBeenCalled())
      return events
    }

    test('inserted rows are parsed', async () => {
      const { collection, channel } = await attached()

      emit(channel, {
        eventType: 'INSERT',
        new: {
          id: 8,
          title: 'Live',
          startsAt: START,
          endsAt: null,
          tags: ['live'],
        },
      })

      expect(collection.get('8')).toMatchObject({
        id: 8n,
        startsAt: new Date(START),
        endsAt: null,
        tags: new Set(['live']),
      })
    })

    test('updated rows are parsed', async () => {
      const { collection, channel } = await attached([
        { id: 8, title: 'Live', startsAt: START, endsAt: null, tags: [] },
      ])

      emit(channel, {
        eventType: 'UPDATE',
        new: {
          id: 8,
          title: 'Live',
          startsAt: START,
          endsAt: END,
          tags: ['a', 'b'],
        },
      })

      expect(collection.get('8')?.endsAt).toEqual(new Date(END))
    })

    test('a deleted row is found by its parsed key', async () => {
      // The wire key `008` parses to 8n, whose collection key is `8`; a delete
      // that skipped parsing would look for `008` and miss the row.
      const { collection, channel } = await attached([
        // The wire carries the bigint as text.
        {
          id: '008' as unknown as number,
          title: 'Live',
          startsAt: START,
          endsAt: null,
          tags: [],
        },
      ])
      expect(collection.has('8')).toBe(true)

      // A delete payload carries only the key columns of the old row.
      emit(channel, { eventType: 'DELETE', old: { id: '008' } })

      expect(collection.has('8')).toBe(false)
    })
  })

  test('a conversion for a column the row does not own is not applied', async () => {
    const requests: Array<{ method: string; body: unknown }> = []
    const row = { id: 1, label: 'a', toString: '2024-01-01T00:00:00.000Z' }
    const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
      global: {
        fetch: (_input, init) => {
          if (init?.method === 'PATCH')
            requests.push({
              method: init.method,
              body: JSON.parse(String(init.body)),
            })
          return Promise.resolve(
            new Response(
              JSON.stringify(
                init?.method === 'PATCH' ? { ...row, label: 'b' } : [row],
              ),
              {
                status: 200,
                headers: {
                  'content-type': 'application/json',
                  'content-range': '0-0/1',
                },
              },
            ),
          )
        },
      },
    })
    // A column named like an inherited method: a PATCH that omits it must not
    // serialize `Object.prototype.toString`.
    const collection = createCollection(
      supabaseCollectionOptions({
        tableName: 'odd',
        keys: ['id'],
        schema: z.object({
          id: z.number(),
          label: z.string(),
          toString: z.date(),
        }),
        supabase,
        queryClient: new QueryClient(),
        syncMode: 'eager',
        parse: { toString: (value) => new Date(String(value)) },
        serialize: { toString: (value: Date) => value.toISOString() },
      }),
    )
    await collection.preload()
    const tx = collection.update('1', (draft) => {
      draft.label = 'b'
    })
    await expect(tx.when('settled')).resolves.toBeDefined()
    expect(requests).toEqual([{ method: 'PATCH', body: { label: 'b' } }])
    await collection.cleanup()
  })
})
