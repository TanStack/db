import { BasicIndex, withCollectionConfigFactory } from '@tanstack/db'
import { queryCollectionOptions } from '@tanstack/query-db-collection'
import {
  subsetOptionsToQueryKey,
  supabaseOnDelete,
  supabaseOnInsert,
  supabaseOnUpdate,
  supabaseQueryFn,
} from './functions'
import { getQueryClient } from './query-client'
import { syncTableSubscription } from './realtime'
import type { RealtimeSyncRun } from './realtime'
import type { ColumnConversions, RowConversions } from './row-conversions'
import type {
  CollectionImpl,
  StringCollationConfig,
  SyncConfigRes,
} from '@tanstack/db'
import type { QueryClient } from '@tanstack/query-core'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { StandardSchemaV1 } from '@standard-schema/spec'

interface SupabaseCollectionOptions<
  TSchema extends StandardSchemaV1,
> extends RowConversions<StandardSchemaV1.InferOutput<TSchema>> {
  /**
   * Controls how string columns are compared when ordering, matching the
   * database's collation settings. If omitted, TanStack DB's default is used.
   */
  defaultStringCollation?: StringCollationConfig
  /**
   * The columns that uniquely identify a row. Used to extract the key for
   * storing the item in the collection and to build the where clause for
   * update and delete operations.
   */
  keys: Array<keyof StandardSchemaV1.InferOutput<TSchema> & string>
  /** The query client */
  queryClient?: QueryClient
  /** Whether to receive updates when a record has been inserted, updated, or deleted by another user */
  realtime?: boolean
  /**
   * Whether to push each query's WHERE clause to the Realtime subscription as a
   * server-side `postgres_changes` filter. Only applies when `realtime` is on.
   * Defaults to `false`, which subscribes to every change on the table and
   * filters client-side — simpler, at the cost of more Realtime traffic. Set to
   * `true` to narrow the subscription server-side.
   */
  realtimeUseFilter?: boolean
  /** The schema of the collection */
  schema: TSchema
  /** The supabase browser client */
  supabase: SupabaseClient
  /**
   * When the table's rows are fetched.
   *
   * - `'on-demand'` (default): rows are loaded per live query, pushing each
   *   query's where/order/limit to PostgREST.
   * - `'eager'`: the whole table is fetched (paging past PostgREST's
   *   `db-max-rows`) as soon as the collection starts syncing, regardless of
   *   the queries run against it. Realtime then subscribes to every change on
   *   the table.
   */
  syncMode?: 'on-demand' | 'eager'
  /** The name of the table in the database */
  tableName: string
}

/**
 * Options key marking a collection created by this package, so queryOnce can
 * tell a collection backed by a Supabase table from any other collection. Its
 * value is the collection's `parse` conversions.
 */
const supabaseCollection = Symbol(`supabaseCollection`)

/**
 * The columns a collection created by this package reads through `parse`, or
 * nothing for any other collection, which has no Supabase table behind it.
 */
export function parsedColumns(
  collection: CollectionImpl,
): Set<string> | undefined {
  const parse = (
    collection.config as {
      [supabaseCollection]?: ColumnConversions[`parse`]
    }
  )[supabaseCollection]
  return parse && new Set(Object.keys(parse))
}

const createSupabaseConfig = <TSchema extends StandardSchemaV1>(
  options: SupabaseCollectionOptions<TSchema>,
) => {
  const {
    tableName,
    keys,
    schema,
    supabase,
    realtime,
    realtimeUseFilter = false,
    syncMode = 'on-demand',
    defaultStringCollation,
    parse,
    serialize,
  } = options
  // if the query client is not provided, use the global query client
  const queryClient = options.queryClient ?? getQueryClient()

  type TItem = StandardSchemaV1.InferOutput<TSchema>

  // Derive the collection key from the configured key columns. A single column
  // keeps its string form (`6` becomes `'6'`). Composite keys encode each
  // value's string form as a JSON array, so distinct tuples cannot share a key
  // the way `'-'` joining let `['a-b', 'c']` and `['a', 'b-c']` do.
  // A Date keeps its milliseconds, which its default string form drops.
  const keyPart = (value: unknown) =>
    value instanceof Date ? value.toISOString() : `${value ?? ``}`
  const getKey = (item: TItem): string | number => {
    const values = keys.map((key) => keyPart(item[key]))
    return values.length === 1 ? values[0]! : JSON.stringify(values)
  }
  // Updates and deletes address rows by these columns; with none, a DELETE
  // would carry no row filter.
  if (keys.length === 0) {
    throw new Error(`supabaseCollectionOptions: keys must name a column`)
  }

  const conversions = { parse, serialize } as ColumnConversions

  // Key columns used to match rows on update and delete.
  const keyColumns = keys as Array<string>

  // Query Collection copies this metadata onto its own observers. A symbol
  // key identifies the Collection without changing cache keys or SSR data.
  const realtimeOwner =
    realtime && typeof supabase.channel === 'function' ? Symbol() : undefined
  const config = queryCollectionOptions({
    id: tableName,
    queryClient,
    getKey,
    schema,
    meta: realtimeOwner && { [realtimeOwner]: true },
    queryKey: (ctx) =>
      subsetOptionsToQueryKey(tableName, ctx, conversions.parse),
    syncMode,
    // Known limitation: the initial fetch does not wait for the Realtime channel
    // to finish subscribing. A row written in the window between this fetch and
    // the subscription going live can be missed by both — the fetch ran before
    // the row existed, and the subscription started after the change was
    // published. Gating the fetch on the subscription closes this gap but couples
    // every first load to Realtime connect latency, so it is intentionally left
    // out and tracked separately.
    queryFn: (ctx) =>
      supabaseQueryFn(supabase, tableName, ctx, {
        keys: keyColumns,
        conversions,
      }),
    onInsert: (ctx) => supabaseOnInsert(supabase, tableName, ctx, conversions),
    onUpdate: (ctx) =>
      supabaseOnUpdate(supabase, tableName, keyColumns, ctx, conversions),
    onDelete: (ctx) =>
      supabaseOnDelete(supabase, tableName, keyColumns, ctx, conversions),
    autoIndex: 'eager',
    defaultIndexType: BasicIndex,
    defaultStringCollation,
  })

  const originalSync = config.sync.sync

  return {
    ...config,
    [supabaseCollection]: conversions.parse ?? {},
    sync: {
      // Keeps the hooks query-db-collection attaches to its sync config, such
      // as the factory that lets a direct write start an idle collection.
      ...config.sync,
      sync: (params: Parameters<typeof originalSync>[0]) => {
        if (!realtimeOwner) return originalSync(params)
        const run: RealtimeSyncRun = {
          collection: params.collection,
          conversions,
          // A retried outage shows nothing before the first ready (RETRY-1).
          health: {
            reportError: (error) => {
              if (params.collection.status === 'ready')
                params.reportError(error)
            },
            reportHealthy: (error) => {
              if (params.collection.status === 'ready')
                params.reportHealthy(error)
            },
          },
          realtimeUseFilter,
          rejectedFilterKeys: new Set(),
          observers: new Map(),
          supabase,
        }
        const reconcile = () => syncTableSubscription(tableName, run)
        const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
          if (
            event.type !== 'observerAdded' &&
            event.type !== 'observerRemoved'
          )
            return
          const { meta } = event.observer.options
          if (!(meta as Record<symbol, unknown> | undefined)?.[realtimeOwner])
            return
          if (event.type === 'observerAdded') {
            // Query Collection installs the request options on every
            // observer it owns.
            run.observers.set(event.observer, meta!.loadSubsetOptions!.where)
          } else {
            run.observers.delete(event.observer)
          }
          reconcile()
        })
        const retire = () => {
          unsubscribe()
          run.observers.clear()
          reconcile()
        }
        try {
          // Query Collection's sync always returns a handle object with
          // `cleanup`, never a bare cleanup function or nothing.
          const sync = originalSync({
            ...params,
            fail(error) {
              retire()
              params.fail(error)
            },
          }) as SyncConfigRes
          return {
            ...sync,
            cleanup() {
              retire()
              return sync.cleanup?.()
            },
          }
        } catch (error) {
          retire()
          throw error
        }
      },
    },
  }
}

export const supabaseCollectionOptions = <TSchema extends StandardSchemaV1>(
  options: SupabaseCollectionOptions<TSchema>,
): ReturnType<typeof createSupabaseConfig<TSchema>> =>
  // Each DbClient materializes its own config, reading through the client's
  // `queryClient` dependency the way query-db-collection does. The config above
  // spreads the query collection's options, which drops that collection's own
  // factory; it would also skip the Realtime wrapper, so this one rebuilds the
  // whole Supabase config.
  withCollectionConfigFactory(createSupabaseConfig(options), (client) =>
    createSupabaseConfig({
      ...options,
      queryClient:
        client.getDependency<QueryClient>(`queryClient`) ?? options.queryClient,
    }),
  )
