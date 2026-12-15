/**
 * Browser-safe recorder for the primary demand model's covered-replay
 * projection. The adapter controls load outcomes; this driver records public
 * rows, health and every subsequent adapter call. It computes no verdict.
 */
import { createCollection } from '../src/collection/index.js'
import { DbClient, collectionOptions } from '../src/client.js'
import { Query } from '../src/query/builder/index.js'
import { eq } from '../src/query/builder/functions.js'
import {
  createLiveQueryCollection,
  liveQueryCollectionOptions,
} from '../src/query/live-query-collection.js'
import { evaluateReferenceExpression } from './reference-expression-oracle.js'
import { retainOracleCleanupObservation } from './oracle-cleanup.js'
import type { CoveredDemandHistory } from './source-health-covered-demand-oracle.js'
import type { LoadSubsetOptions, SyncConfig } from '../src/types.js'

type Row = { id: number; parentId: number; tag?: number }
type SyncParams = Parameters<SyncConfig<Row, number>[`sync`]>[0]
export type CoveredDemandSnapshot = {
  status: string
  hasError: boolean
  originalCause: boolean
  rows: Array<Array<number | null>>
  pending: number
  requests: Array<Array<number>>
}
export type CoveredDemandTrace = {
  failed: CoveredDemandSnapshot
  covered: CoveredDemandSnapshot
  updates: Array<CoveredDemandSnapshot>
  cleanupErrors?: ReadonlyArray<string>
  nativeErrors?: ReadonlyArray<string>
}
const task = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

export async function receiveCoveredDemand(
  history: CoveredDemandHistory,
): Promise<CoveredDemandTrace> {
  const cause = new Error(`controlled child acquisition failed`)
  const truth = [1, 2, 3].map((key) => ({ id: key * 10, parentId: key }))
  let parentSync!: SyncParams
  let childSync!: SyncParams
  let throwNext = false
  const requests: Array<Array<number>> = []
  const pending = new Set<{
    resolve: () => void
    reject: (error: unknown) => void
    result: Promise<void>
  }>()
  const parents = createCollection<Row, number>({
    getKey: (row) => row.id,
    gcTime: 0,
    sync: {
      sync: (sync) => {
        parentSync = sync
        sync.begin()
        sync.write({ type: `insert`, value: { id: 1, parentId: 1 } })
        sync.commit()
        sync.markReady()
      },
    },
  })
  const children = createCollection<Row, number>({
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    gcTime: 0,
    sync: {
      sync: (sync) => {
        childSync = sync
        sync.markReady()
        return {
          loadSubset: (request: LoadSubsetOptions) => {
            const rows = truth.filter(
              (row) =>
                !request.where ||
                evaluateReferenceExpression(request.where, row) === true,
            )
            requests.push(rows.map((row) => row.parentId))
            if (throwNext) {
              throwNext = false
              throw cause
            }
            let resolve!: () => void
            let reject!: (error: unknown) => void
            const supplied = new Promise<void>((yes, no) => {
              resolve = yes
              reject = no
            })
            const load = {
              resolve,
              reject,
              result: supplied.then(() => {
                sync.begin()
                for (const row of rows)
                  sync.write({
                    type: children.base.has(row.id) ? `update` : `insert`,
                    value: row,
                  })
                return Promise.resolve(sync.commit()).then(() => {})
              }),
            }
            pending.add(load)
            request.signal?.addEventListener(
              `abort`,
              () => {
                pending.delete(load)
                reject(new DOMException(`aborted`, `AbortError`))
              },
              { once: true },
            )
            // Observe without replacing the result the real subscription receives.
            void load.result.then(
              () => pending.delete(load),
              () => pending.delete(load),
            )
            return load.result
          },
        }
      },
    },
  })
  const joined = new Query()
    .from({ parent: parents })
    .leftJoin({ child: children }, ({ parent, child }) =>
      eq(parent.id, child.parentId),
    )
  const definition =
    history.receiver === `windowed`
      ? joined.orderBy(({ parent }) => parent.id).limit(2)
      : joined
  const id = `covered-demand-${Math.random().toString(36).slice(2)}`
  const options = liveQueryCollectionOptions({ id, query: definition })
  const query =
    history.construction === `standalone`
      ? createLiveQueryCollection({ id, query: definition })
      : history.construction === `client`
        ? new DbClient().collection(collectionOptions(id, () => options))
        : history.construction === `replaced-utils`
          ? createCollection({ ...options, utils: { replaced: () => true } })
          : createCollection(options)
  const capture = (since = requests.length): CoveredDemandSnapshot => ({
    status: query.status,
    hasError: query.health.error !== null,
    originalCause: query.health.error?.cause === cause,
    rows: query.toArray
      .map(({ parent, child }) => [
        parent.id,
        child?.id ?? null,
        parent.tag ?? 0,
      ])
      .sort((a, b) => a[0]! - b[0]!),
    pending: pending.size,
    requests: requests.slice(since).map((keys) => [...keys]),
  })
  const settle = async (succeeded: boolean) => {
    // Each turn awaits the actual promises returned to production, including
    // their applied receipts. The bound detects apparatus non-quiescence; it
    // is not a sleep intended to imply request completion.
    for (let turn = 0; turn < 8; turn++) {
      const loads = [...pending]
      for (const load of loads)
        if (succeeded) load.resolve()
        else load.reject(cause)
      await Promise.allSettled(loads.map((load) => load.result))
      await task()
      if (pending.size === 0) return
    }
    throw new Error(`The covered-demand adapter did not quiesce`)
  }
  return retainOracleCleanupObservation<CoveredDemandTrace>(async () => {
    if (history.receiver === `deferred` && !children._deferSyncStart())
      throw new Error(`The receiving child sync start did not defer`)
    const preload = query.preload()
    void preload.catch(() => {})
    await task()
    await settle(true)
    await preload
    throwNext = history.failure === `throw`
    parentSync.begin()
    parentSync.write({
      type: `insert`,
      value: { id: history.key, parentId: history.key },
    })
    parentSync.commit()
    await task()
    await settle(false)
    const failed = capture()
    for (let attempt = 1; attempt <= history.replayAttempts; attempt++) {
      if (history.replay === `truncate`) {
        childSync.begin()
        childSync.truncate({ markReady: false })
        childSync.commit()
      } else {
        void children.reload().catch(() => {})
      }
      await task()
      await settle(attempt === history.replayAttempts)
    }
    const covered = capture()
    const updates: Array<CoveredDemandSnapshot> = []
    for (let index = 0; index < history.updates; index++) {
      const since = requests.length
      const key = history.updateFailedParent ? history.key : 1
      parentSync.begin()
      parentSync.write({
        type: `update`,
        value: { id: key, parentId: key, tag: index + 1 },
      })
      parentSync.commit()
      await task()
      // Any unexpected acquisition stays held at the promised cut.
      updates.push(capture(since))
    }
    return { failed, covered, updates }
  }, [
    () => query.cleanup(),
    () => parents.cleanup(),
    () => children.cleanup({ dependents: true }),
  ])
}
