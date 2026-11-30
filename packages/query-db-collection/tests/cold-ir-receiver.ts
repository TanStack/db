import { QueryClient } from '@tanstack/query-core'
import { createCollection } from '@tanstack/db'
import { withOracleCleanup } from '../../db/tests/oracle-cleanup.js'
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
  let leadingReads = 0
  const matching = { ...row, eligible: true }
  Object.defineProperty(matching, 'leadingRead', {
    get() {
      leadingReads++
      return true
    },
  })
  const nonmatching = { ...row, id: 2, eligible: false }
  const options = queryCollectionOptions({
    queryClient: client,
    queryKey: ['cold-received-subset'],
    queryFn: () => Promise.resolve(request.orderBy ? [matching] : []),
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
  return withOracleCleanup(async () => {
    await receiver.preload()
    // An ownerless direct row makes a later unbounded subset fetch reconcile
    // the received WHERE expression as well as ordered-page expressions.
    await receiver.utils.writeInsert(
      request.orderBy ? [matching] : [matching, nonmatching],
    )
    if (!sync?.loadSubset) throw new Error('Missing subset receiver')
    const result = sync.loadSubset(request)
    if (result !== true) await result
    return {
      rows: receiver.toArray.map((item) => item.id),
      orderedEvaluation: leadingReads > 0,
    }
  }, [() => receiver.cleanup(), () => client.clear()])
}
