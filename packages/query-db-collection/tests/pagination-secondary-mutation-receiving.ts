/**
 * Native receiving paths for the primary pagination secondary-mutation law.
 * This factory supplies transport, adapter source writes and public observation
 * only. Core's shared ordinal model and comparison judge every receiving path.
 * Native core and real Query static/function-key sources keep all Collections
 * and IR in their built DB runtime; only plain row observations cross to core.
 */
import { QueryClient } from '@tanstack/query-core'
import {
  BasicIndex,
  createCollection,
  createLiveQueryCollection,
  getLoadSubsetDemandKey,
} from '@tanstack/db'
import { queryCollectionOptions } from '../src/query'
import type {
  Factory,
  Row,
} from '../../db/tests/query/pagination-secondary-mutation-oracle'
import type { Collection, SyncConfig } from '@tanstack/db'
import type { QueryKey } from '@tanstack/query-core'

export const createSecondaryMutationNativeSource: Factory = ({
  id,
  history,
  answer,
}) => {
  const query = history.receiver !== 'native-core'
  const functionKey = history.receiver === 'native-query-function'
  let functionCalls = 0
  let sync!: Parameters<SyncConfig<Row, number>['sync']>[0]
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
    },
  })
  const common = {
    id,
    getKey: (row: Row) => row.id,
    syncMode: 'on-demand' as const,
    autoIndex: history.autoIndex,
    defaultIndexType: BasicIndex,
    defaultStringCollation: { stringSort: 'lexical' as const },
  }
  const installed = new Map<number, Row>()
  let source: Collection<Row, number>
  if (query) {
    const options = queryCollectionOptions<Row, unknown, QueryKey, number>({
      ...common,
      queryClient: client,
      queryKey: functionKey
        ? (request) => {
            functionCalls++
            const demand = getLoadSubsetDemandKey(request)
            return demand === undefined ? [id] : [id, demand]
          }
        : [id],
      queryFn: ({ meta }) => answer(meta!.loadSubsetOptions!),
    })
    const start = options.sync.sync
    // A legal sync-adapter update isolates core's invalidation. Query cache
    // invalidation would independently fetch and could conceal its omission.
    source = createCollection({
      ...options,
      sync: {
        ...options.sync,
        sync(operations) {
          sync = operations
          return start(operations)
        },
      },
    })
  } else {
    source = createCollection<Row, number>({
      ...common,
      sync: {
        sync(operations) {
          sync = operations
          sync.markReady()
          return {
            async loadSubset(request) {
              const rows = await answer(request)
              sync.begin()
              for (const row of rows) {
                const prior = installed.get(row.id)
                if (prior && prior.rank === row.rank && prior.tie === row.tie)
                  continue
                sync.write({
                  type: prior ? 'update' : 'insert',
                  value: { ...row },
                })
                installed.set(row.id, row)
              }
              const receipt = sync.commit()
              if (receipt !== true) await receipt
            },
            unloadSubset() {},
          }
        },
      },
    })
  }
  const live = createLiveQueryCollection((q) =>
    q
      .from({ [history.alias]: source })
      .orderBy((values) => values[history.alias]!.rank, history.direction)
      .orderBy(
        (values) => values[history.alias]!.tie,
        history.secondaryDirection,
      )
      .orderBy((values) => values[history.alias]!.id, 'asc')
      .limit(history.width)
      .select((values) => ({
        id: values[history.alias]!.id,
        rank: values[history.alias]!.rank,
        tie: values[history.alias]!.tie,
      })),
  )
  const project = ({ id: rowId, rank, tie }: Row): Row => ({
    id: rowId,
    rank,
    tie,
  })
  return {
    receiver: history.receiver,
    functionKeyUsed: () => functionCalls > 0,
    preload: () => live.preload(),
    async update(rows) {
      sync.begin()
      for (const row of rows) {
        sync.write({
          type: 'update',
          value: row,
        })
        installed.set(row.id, row)
      }
      const receipt = sync.commit()
      if (receipt !== true) await receipt
    },
    snapshot: () => ({
      rows: live.toArray.map(project),
      source: source.toArray.map(project),
      status: live.status,
    }),
    subscribe(callback) {
      const subscription = live.subscribeChanges(callback, {
        includeInitialState: false,
      })
      return () => subscription.unsubscribe()
    },
    cleanups: [
      () => live.cleanup(),
      () => source.cleanup(),
      () => client.clear(),
    ],
  }
}
