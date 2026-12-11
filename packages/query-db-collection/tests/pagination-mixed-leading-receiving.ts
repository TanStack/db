// A real Query Collection source factory for the homogeneous leading-tie pagination
// companion. It supplies transport and key construction only; the core owner's
// grammar, model, observations and refinement check remain shared.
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
import {
  mixedLeadingCollation,
  mixedLeadingMarkedIds,
} from '../../db/tests/query/pagination-mixed-leading-oracle'
import type {
  MixedLeadingRow,
  MixedLeadingSourceFactory,
} from '../../db/tests/query/pagination-mixed-leading-oracle'
import type { QueryKey } from '@tanstack/query-core'

export const createMixedLeadingQuerySource: MixedLeadingSourceFactory = ({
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
    queryCollectionOptions<MixedLeadingRow, unknown, QueryKey, number>({
      id,
      getKey: (row) => row.id,
      queryClient: client,
      queryKey: history.functionKey
        ? (options) => {
            functionCalls++
            const demand = getLoadSubsetDemandKey(options)
            return demand === undefined ? [id] : [id, demand]
          }
        : [id],
      queryFn: ({ meta }) => answer(meta!.loadSubsetOptions!),
      syncMode: `on-demand`,
      defaultStringCollation: mixedLeadingCollation(history),
      autoIndex: history.autoIndex,
      defaultIndexType: BasicIndex,
    }),
  )
  // Markers, source and receiving live query all use this built @tanstack/db
  // import. No production value crosses into the core source runtime.
  const markers = createCollection<{ id: number }, number>({
    id: `${id}-markers`,
    getKey: (row) => row.id,
    sync: {
      sync: (operations) => {
        operations.begin()
        for (const rowId of mixedLeadingMarkedIds(history))
          operations.write({ type: `insert`, value: { id: rowId } })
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
      .orderBy(({ row }) => row.rank, {
        direction: history.direction,
        nulls: `first`,
      })
      .orderBy(({ row }) => row.id, history.tieDirection)
      .limit(history.width)
      .select(({ row }) => ({ id: row.id, rank: row.rank }))
  })
  return {
    functionKeyUsed: () => functionCalls > 0,
    preload: () => live.preload(),
    move: () =>
      live.utils.setWindow({
        offset: history.width + history.numericExtra,
        limit: history.width,
      }),
    snapshot: () => ({
      rows: live.toArray.map(({ id: rowId, rank }) => ({ id: rowId, rank })),
      source: source.toArray.map(({ id: rowId, rank }) => ({
        id: rowId,
        rank,
      })),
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
