import { QueryClient } from '@tanstack/query-core'
import * as db from '@tanstack/db'
import {
  registerOrderedIncludeAdmission,
  registerPreloadWithHeldWindow,
} from '../../db/tests/query/ordered-include-admission-oracle.js'
import { registerOrderedWindowReplayCalls } from '../../db/tests/query/ordered-window-replay-calls-oracle.js'
import { registerOrderedWindowIncludeRetry } from '../../db/tests/query/ordered-window-include-retry-oracle.js'
import {
  registerOrderedIncludeParticipants,
  registerOrderedIncludePublication,
} from '../../db/tests/query/ordered-include-publication-oracle.js'
import { queryCollectionOptions } from '../src/query.js'
import { registerCompletedDemandRetry } from '../../db/tests/query/includes-demand-retry-oracle.js'
import type { IncludePublicationProvider } from '../../db/tests/query/ordered-include-publication-oracle.js'

/**
 * This receiving path uses the real Query collection in on-demand mode.
 * The shared driver controls the provider's response, then Query translates
 * that response into sync writes and settles the acquisition. It runs the
 * same public window model and comparison as the core receiver.
 */
const queryProvider: IncludePublicationProvider = (provide) => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  })
  const collection = db.createCollection(
    queryCollectionOptions({
      queryClient,
      queryKey: ({ where }) =>
        where === undefined
          ? ['ordered-include-publication']
          : ['ordered-include-publication', where],
      queryFn: ({ meta, signal }) =>
        provide({
          where: meta?.loadSubsetOptions?.where,
          signal,
        }),
      syncMode: 'on-demand',
      autoIndex: 'eager',
      defaultIndexType: db.BasicIndex,
      getKey: (child) => child.id,
    }),
  )
  return {
    collection,
    async cleanup() {
      await collection.cleanup()
      queryClient.clear()
    },
  }
}

registerOrderedIncludePublication({
  id: 'replay.query-include-publication',
  owns: ['src/query.ts#queryCollectionOptions'],
  provider: queryProvider,
  canTruncate: false,
  db,
})

registerOrderedIncludeParticipants({
  id: 'replay.query-include-participants',
  owns: ['src/query.ts#queryCollectionOptions'],
  provider: queryProvider,
  db,
})

registerOrderedIncludeAdmission({
  id: 'replay.query-include-admission',
  owns: ['src/query.ts#queryCollectionOptions'],
  provider: queryProvider,
  canLoadSynchronously: false,
  db,
})

registerPreloadWithHeldWindow({
  id: 'replay.query-preload-held-window',
  owns: ['src/query.ts#queryCollectionOptions'],
  db,
  provider: queryProvider,
})

registerOrderedWindowReplayCalls({
  id: 'replay.query-window-demand',
  owns: ['src/query.ts#queryCollectionOptions'],
  db,
  provider: queryProvider,
  canTruncate: false,
})

registerOrderedWindowIncludeRetry({
  id: 'replay.query-retry-after-include-input',
  owns: ['src/query.ts#queryCollectionOptions'],
  db,
  provider: queryProvider,
})

// Keep the peer's successful exact Query active. Infinite staleTime excludes
// provider freshness policy as a reason to revalidate a different demand.
const cachedQueryProvider: IncludePublicationProvider = (provide) => {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity, staleTime: Infinity },
    },
  })
  const collection = db.createCollection(
    queryCollectionOptions({
      queryClient,
      queryKey: ({ where }) => ['completed-demand-retry', where],
      queryFn: ({ meta, signal }) =>
        provide({ where: meta?.loadSubsetOptions?.where, signal }),
      syncMode: 'on-demand',
      autoIndex: 'eager',
      defaultIndexType: db.BasicIndex,
      getKey: (row) => row.id,
    }),
  )
  return {
    collection,
    async cleanup() {
      await collection.cleanup()
      queryClient.clear()
    },
  }
}

registerCompletedDemandRetry({
  id: 'replay.query-completed-demand-retry',
  owns: ['src/query.ts#queryCollectionOptions'],
  provider: cachedQueryProvider,
})
