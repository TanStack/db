/**
 * Real native Query Collection receiving paths for the core implicit-key law.
 * The shared module supplies histories, controlled request answers, the ordinal
 * model, and every judgment. This factory keeps native Collections and IR in
 * their own DB runtime and records only public rows, status and window values.
 */
import { QueryClient } from '@tanstack/query-core'
import {
  BasicIndex,
  createCollection,
  createLiveQueryCollection,
  eq,
  getLoadSubsetDemandKey,
  isUndefined,
  not,
} from '@tanstack/db'
import { queryCollectionOptions } from '../src/query'
import { implicitKeyMarkedIds } from '../../db/tests/query/pagination-implicit-key-oracle'
import type {
  ImplicitKeyRow,
  ImplicitKeySourceFactory,
} from '../../db/tests/query/pagination-implicit-key-oracle'
import type { QueryKey } from '@tanstack/query-core'

export const createImplicitKeyQuerySource: ImplicitKeySourceFactory = ({
  id,
  history,
  answer,
}) => {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
    },
  })
  let functionCalls = 0
  const source = createCollection(
    queryCollectionOptions<ImplicitKeyRow, unknown, QueryKey, number>({
      id,
      getKey: (row) => row.id,
      queryClient: client,
      queryKey: history.functionKey
        ? (request) => {
            functionCalls++
            const demand = getLoadSubsetDemandKey(request)
            return demand === undefined ? [id] : [id, demand]
          }
        : [id],
      queryFn: ({ meta }) => answer(meta!.loadSubsetOptions!),
      syncMode: `on-demand`,
      autoIndex: history.autoIndex,
      defaultIndexType: BasicIndex,
      defaultStringCollation: { stringSort: `lexical` },
    }),
  )
  const markers = createCollection<{ id: number }, number>({
    id: `${id}-markers`,
    getKey: (row) => row.id,
    sync: {
      sync(operations) {
        operations.begin()
        for (const key of implicitKeyMarkedIds(history))
          operations.write({ type: `insert`, value: { id: key } })
        operations.commit()
        operations.markReady()
      },
    },
  })
  const live = createLiveQueryCollection((query) => {
    const from =
      history.cut === `initial joined`
        ? query
            .from({ row: source })
            .leftJoin({ marker: markers }, ({ row, marker }) =>
              eq(row.id, marker.id),
            )
            .where(({ marker }) => not(isUndefined(marker.id)))
        : query.from({ row: source })
    return from
      .orderBy(({ row }) => row.rank, history.direction)
      .limit(history.width)
      .select(({ row }) => ({ id: row.id, rank: row.rank }))
  })
  return {
    functionKeyUsed: () => functionCalls > 0,
    subscribe: (listener) => {
      const subscription = live.subscribeChanges(listener, {
        includeInitialState: false,
      })
      return () => subscription.unsubscribe()
    },
    preload: () => live.preload(),
    move: () =>
      live.utils.setWindow({ offset: history.width, limit: history.width }),
    snapshot: () => ({
      rows: live.toArray.map(({ id: key, rank }) => ({ id: key, rank })),
      source: source.toArray.map(({ id: key, rank }) => ({ id: key, rank })),
      status: live.status,
      window: live.utils.getWindow() ?? null,
    }),
    cleanups: [
      () => live.cleanup(),
      () => source.cleanup(),
      () => markers.cleanup(),
      () => client.clear(),
    ],
  }
}
