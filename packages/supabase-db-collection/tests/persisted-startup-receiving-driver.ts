/** The shared Query startup fixture controls only the cache and response cut.
 * Supabase supplies the production options and consumes the response over its
 * PostgREST HTTP boundary. The persisted startup model judges visible and
 * durable rows and source ownership.
 */
import { createClient } from '@supabase/supabase-js'
import { z } from 'zod'
import { createQueryStartupAdapter } from '../../query-db-collection/tests/persisted-startup-driver'
import { supabaseCollectionOptions } from '../src/index'

type StartupOptions = ReturnType<
  Parameters<typeof createQueryStartupAdapter>[0]
>

const schema = z.object({ id: z.string(), value: z.number() })
let nextClient = 0

export const supabaseStartupAdapter = createQueryStartupAdapter(
  ({ id, client, disabled, pending, initialData, queryFn }) => {
    client.setQueryDefaults([id], {
      enabled: !disabled,
      staleTime: pending ? 0 : Infinity,
      initialData,
    })
    const supabase = createClient(`http://localhost:54321`, `test-key`, {
      auth: {
        persistSession: false,
        storageKey: `supabase-startup-${nextClient++}`,
      },
      global: {
        async fetch() {
          const rows = await queryFn()
          return Response.json(rows, {
            headers: { 'content-range': `*/${rows.length}` },
          })
        },
      },
    })
    return supabaseCollectionOptions({
      tableName: id,
      schema,
      keys: [`id`],
      supabase,
      queryClient: client,
      syncMode: `eager`,
      // The common Query fixture is typed for options without a schema.
      // Keep the production schema; the authored rows already satisfy it.
    }) as unknown as StartupOptions
  },
)
