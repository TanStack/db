import { QueryClient } from '@tanstack/query-core'
import { createCollection } from '@tanstack/db'
import { queryCollectionOptions } from '../src/query.js'
import type { LoadSubsetOptions, SyncConfigRes } from '@tanstack/db'

// The adapter and Collection resolve one package instance. The oracle supplies
// only structural IR; this receiving driver supplies no expected answer.
export async function receiveColdSubset(
  row: { id: number; args: Array<unknown> },
  request: LoadSubsetOptions,
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const options = queryCollectionOptions({
    queryClient: client,
    queryKey: ['cold-received-subset'],
    queryFn: async () => [row],
    getKey: (item) => item.id,
    syncMode: 'on-demand',
  })
  let sync: SyncConfigRes | undefined
  const receiver = createCollection({
    ...options,
    sync: {
      ...options.sync,
      sync(params) {
        const result = options.sync.sync(params)
        if (!result || typeof result !== 'object')
          throw new Error('Query sync returned no load interface')
        sync = result
        return result
      },
    },
  })
  try {
    await receiver.preload()
    // An ownerless direct row makes a later unbounded subset fetch reconcile
    // the received WHERE expression as well as ordered-page expressions.
    await receiver.utils.writeInsert(row)
    if (!sync?.loadSubset) throw new Error('Missing subset receiver')
    const result = sync.loadSubset(request)
    if (result !== true) await result
    return receiver.toArray.map((item) => item.id)
  } finally {
    await receiver.cleanup()
    client.clear()
  }
}
