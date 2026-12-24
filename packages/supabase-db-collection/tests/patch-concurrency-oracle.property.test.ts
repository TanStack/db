/**
 * This oracle owns a Supabase Collection update's promise to preserve a
 * concurrent server write to a column the client did not edit, checked on
 * the server row and the Collection's row once the transaction settles. It
 * owns `src/functions.ts#supabaseOnUpdate`.
 *
 * ```ts
 * collection.update(id, (draft) => { draft.title = 'local' }).when('settled')
 *   // → the server row keeps a concurrent write to `note`, with the new `title`
 *   // → collection.get(id) shows that same returned row
 * ```
 *
 * Supabase PATCH assigns the columns the client edited. An unrelated server
 * write between preload and PATCH remains committed, and the returned row
 * becomes the Collection's visible row when the transaction settles. The
 * provider applies ordinary PATCH assignments to its latest row. The model
 * predicts the two disjoint edits without inspecting the request body.
 */
import { createClient } from '@supabase/supabase-js'
import { createCollection } from '@tanstack/db'
import { QueryClient } from '@tanstack/query-core'
import fc from 'fast-check'
import { z } from 'zod'
import { differs, oracleProperty, pass } from '../../db/tests/oracle-property'
import { supabaseCollectionOptions } from '../src/index'

const schema = z.object({ id: z.number(), title: z.string(), note: z.string() })
const fields = [`title`, `note`] as const
const history = fc.record({
  id: fc.integer({ min: 1, max: 100 }),
  edited: fc.constantFrom(...fields),
  local: fc.string({ maxLength: 16 }),
  remote: fc.string({ maxLength: 16 }),
})
type History = typeof history extends fc.Arbitrary<infer T> ? T : never
let clientNumber = 0

oracleProperty({
  id: `supabase.patch-concurrency`,
  law: {
    statement: `A settled Supabase update preserves concurrent changes to columns the client did not edit.`,
    authority: `PostgREST PATCH updates supplied columns. Collection update supplies the edited fields in mutation.changes.`,
    limits: `One row, two independently editable string columns, one disjoint concurrent write, controlled PostgREST fetch transport, eager Collection.`,
  },
  owns: [`src/functions.ts#supabaseOnUpdate`],
  histories: {
    arbitrary: history,
    runs: 40,
    fixedSeeds: [2376],
    states: fields,
    constructed: fields.map((edited) => ({
      name: edited,
      enters: [edited],
      build: (history: History) => ({ ...history, edited }),
    })),
  },
  model: ({ id, edited, local, remote }) =>
    edited === `title`
      ? { id, title: `local:${local}`, note: `remote:${remote}` }
      : { id, note: `local:${local}`, title: `remote:${remote}` },
  driver: async ({ id, edited, local, remote }, observe) => {
    let server = { id, title: `initial-title`, note: `initial-note` }
    // Assigned inside the fetch closure, which control flow cannot see.
    let patched = false as boolean
    const supabase = createClient(`http://localhost:54321`, `test-key`, {
      auth: {
        persistSession: false,
        storageKey: `supabase-patch-${clientNumber++}`,
      },
      global: {
        async fetch(resource, options) {
          if (options?.method === `PATCH`) {
            if (new URL(String(resource)).searchParams.get(`id`) !== `eq.${id}`)
              throw new Error(`PATCH did not address the row`)
            server = { ...server, ...JSON.parse(String(options.body)) }
            patched = true
            return Response.json(server)
          }
          return Response.json([server], {
            headers: { 'content-range': `0-0/1` },
          })
        },
      },
    })
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    const collection = createCollection(
      supabaseCollectionOptions({
        tableName: `rows`,
        keys: [`id`],
        schema,
        supabase,
        queryClient,
        syncMode: `eager`,
      }),
    )
    try {
      await collection.preload()
      server = {
        ...server,
        [edited === `title` ? `note` : `title`]: `remote:${remote}`,
      }
      const transaction = collection.update(String(id), (draft) => {
        draft[edited] = `local:${local}`
      })
      await transaction.when(`settled`)
      if (patched) observe(`reach`, edited)
      observe(`server`, server)
      const row = collection.get(String(id))
      observe(
        `collection`,
        row && { id: row.id, title: row.title, note: row.note },
      )
    } finally {
      await collection.cleanup()
      queryClient.clear()
    }
  },
  check: (_history, trace, expected) => {
    for (const checkpoint of [`server`, `collection`]) {
      const result = differs(
        checkpoint,
        `preserve concurrent columns`,
        trace.find((entry) => entry.checkpoint === checkpoint)?.value,
        expected,
      )
      if (result) return result
    }
    return pass
  },
})
