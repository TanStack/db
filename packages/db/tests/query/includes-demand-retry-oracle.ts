import { fc } from '@fast-check/vitest'
import { createDeferred } from '../../src/deferred.js'
import { SubsetDemandController } from '../../src/query/live/subset-demand-controller.js'
import { oracleProperty, pass, violation } from '../oracle-config.js'
import { evaluateReferenceExpression } from '../reference-expression-oracle.js'
import { flushPromises, withOracleCleanup } from '../utils.js'
import type { Observation } from '../oracle-config.js'
import type * as DbModule from '../../src/index.js'
import type { IncludePublicationProvider } from './ordered-include-publication-oracle.js'

/**
 * A failed demand does not make a different, completed exact demand stale.
 * ARCHITECTURE's demand grouping contract distinguishes normal acquisition
 * from an explicit refetch; its applied-settlement contract permits reuse of
 * completed exact work. A peer keeps the completed demand's acquisition live,
 * so this judgment needs no cache-retention or provider-freshness assumption.
 * Retrying the failed exact demand is the contrasting case: that retry must
 * reach the provider and wait for its new rows.
 *
 * The model names two authored key sets and records their backend reads and
 * applied values. It has no controller segments, acquisition classifiers or
 * refetch flag. The same comparison runs over a controlled cached core sync
 * adapter and Query's actual completed-observer reuse. A held backend response
 * distinguishes an unnecessary revalidation from settled cached acquisition.
 */
const states = [
  'cached disjoint demand after failure',
  'cached overlapping demand after failure',
  'retry the failed exact demand',
] as const
type State = (typeof states)[number]
type History = { first: number; width: number; gap: number; state: State }
type Child = { id: number; parentId: number; value: number }
type Db = Pick<typeof DbModule, 'BasicIndex' | 'createCollection'>
const law =
  'A failed demand only revalidates its own exact retry; another held completed exact demand remains reusable.'

/**
 * This fixture exposes adapter-level completed reuse, an allowed behavior of
 * loadSubset. Its exact cache retains results and errors, as an existing Query
 * observer does; explicit refetch replaces that result. Every successful load
 * still applies its rows and obtains an independent core acquisition. Query
 * supplies the separate real-provider receiver instead of this fixture's cache.
 */
export const controlledCachedDemandProvider =
  (db: Db): IncludePublicationProvider =>
  (provide) => {
    const results = new Map<string, Promise<Array<Child>>>()
    const collection = db.createCollection<Child>({
      getKey: (row) => row.id,
      syncMode: 'on-demand',
      autoIndex: 'eager',
      defaultIndexType: db.BasicIndex,
      sync: {
        sync(operations) {
          operations.markReady()
          return {
            async loadSubset(options) {
              const identity = JSON.stringify(options.where)
              const result =
                (!options.refetch && results.get(identity)) || provide(options)
              results.set(identity, result)
              const rows = await result
              if (options.signal?.aborted) return
              operations.begin()
              for (const value of rows)
                operations.write({
                  type: collection.has(value.id) ? 'update' : 'insert',
                  value,
                })
              await operations.commit()
            },
          }
        },
      },
    })
    return { collection, cleanup: () => collection.cleanup() }
  }

export function registerCompletedDemandRetry({
  id: propertyId,
  owns,
  provider,
}: {
  id: string
  owns: Array<string>
  provider: IncludePublicationProvider
}) {
  const requiredState = new WeakMap<History, State>()
  oracleProperty({
    id: propertyId,
    owns,
    law: {
      statement: law,
      authority:
        'Live-query ARCHITECTURE.md, Demand grouping and ownership (completed exact-request reuse and explicit refetch), Source cancellation and applied settlement, and normative laws 6, 7 and 10; LoadSubsetOptions.refetch; query-collection.md, Query Options and the retained exact Query cache acquisition contract.',
      limits:
        'One controller changes between two finite integer key sets while a peer holds completed exact coverage. Core uses an adapter with completed-result reuse; the Query receiver uses a real QueryClient with infinite staleTime. This checks backend calls, source rows and load receipts, not general request-volume optimality or cache eviction.',
    },
    histories: {
      arbitrary: fc.record({
        first: fc.integer({ min: -50, max: 50 }),
        width: fc.integer({ min: 2, max: 4 }),
        gap: fc.integer({ min: 1, max: 8 }),
        state: fc.constantFrom(...states),
      }),
      runs: 12,
      fixedSeeds: [2326],
      states,
      constructed: states.flatMap((state) =>
        Array.from({ length: 5 }, (_, index) => ({
          name: `${state}/${index}`,
          enters: [state],
          build(sample: History) {
            const history = { ...sample, state }
            requiredState.set(history, state)
            return history
          },
        })),
      ),
    },
    resolve(history) {
      const { first, width, gap, state } = history
      const cached = Array.from({ length: width }, (_, index) => first + index)
      const start =
        state === 'cached overlapping demand after failure'
          ? first + 1
          : first + width + gap
      const failed = Array.from({ length: width }, (_, index) => start + index)
      const retry = state === 'retry the failed exact demand'
      return {
        state,
        required: requiredState.get(history),
        cached,
        failed,
        next: retry ? failed : cached,
        retry,
      }
    },
    // Distinct exact key sets are separate backend data. Only the authored
    // retry invalidates one of those completed reads; overlap does not.
    model({ cached, failed, next, retry }) {
      const calls = [cached, failed, ...(retry ? [failed] : [])]
      const cachedRows = cached.map((id) => ({ id, parentId: id, value: 1 }))
      const allRows = retry
        ? [...cachedRows, ...next.map((id) => ({ id, parentId: id, value: 2 }))]
        : cachedRows
      return {
        held: {
          calls,
          readyOutcome: retry ? 'pending' : 'fulfilled',
          rows: cachedRows,
          keyErrors: retry ? failed.length : 0,
        },
        settled: {
          calls,
          readyOutcome: 'fulfilled',
          rows: allRows.sort((left, right) => left.id - right.id),
          keyErrors: 0,
        },
      }
    },
    async driver({ state, cached, failed, next }, observe) {
      const allKeys = [...new Set([...cached, ...failed])].sort((a, b) => a - b)
      const held = createDeferred<Array<Child>>()
      const fault = new Error('the distinct demand failed')
      const calls: Array<Array<number>> = []
      let phase: 'cached' | 'failed' | 'replacement' = 'cached'
      const source = provider((options) => {
        const keys = allKeys.filter(
          (parentId) =>
            options.where === undefined ||
            evaluateReferenceExpression(options.where, { parentId }) === true,
        )
        calls.push(keys)
        if (phase === 'failed') return Promise.reject(fault)
        if (phase === 'replacement') return held.promise
        return Promise.resolve(
          keys.map((id) => ({ id, parentId: id, value: 1 })),
        )
      })
      // These are per-key controller callbacks, not public health-tree nodes.
      const errors = new Map<string, Error>()
      const controller = new SubsetDemandController((_plan, key, error) => {
        if (error) errors.set(key, error)
        else errors.delete(key)
      })
      const peer = new SubsetDemandController()
      const subscription = source.collection.subscribeChanges(() => {}, {
        includeInitialState: false,
      })
      const peerSubscription = source.collection.subscribeChanges(() => {}, {
        includeInitialState: false,
      })
      const plan = {
        id: 'completed-demand-retry',
        path: ['parentId'],
        collectionId: source.collection.id,
        initialKeys: new Set(),
        SubsetDemandController,
      }
      const request = (keys: Array<number>) => {
        // This is the controller's ready promise, not a sync commit receipt.
        const readyState = { outcome: 'pending' }
        const result = controller.setDemand(subscription, plan, new Set(keys))
        const settled = Promise.resolve(result.ready).then(
          () => (readyState.outcome = 'fulfilled'),
          (error: unknown) =>
            (readyState.outcome =
              error === fault ? 'own-error' : 'other-error'),
        )
        return { readyState, settled }
      }
      const readRows = () =>
        [...source.collection.base.values()].sort((a, b) => a.id - b.id)
      await withOracleCleanup(async () => {
        const peerResult = peer.setDemand(
          peerSubscription,
          plan,
          new Set(cached),
        )
        await peerResult.ready
        phase = 'failed'
        const initial = request(failed)
        await initial.settled
        if (
          initial.readyState.outcome === 'own-error' &&
          JSON.stringify(readRows()) ===
            JSON.stringify(
              cached.map((id) => ({ id, parentId: id, value: 1 })),
            ) &&
          calls.length === 2
        )
          observe('reach', state)
        phase = 'replacement'
        const replacement = request(next)
        // An actual cached receipt is already applied. One host turn drains
        // its Promise reactions while any new backend response remains held.
        await flushPromises()
        observe('held', {
          calls: calls.map((keys) => [...keys]),
          readyOutcome: replacement.readyState.outcome,
          rows: readRows(),
          keyErrors: errors.size,
        })
        held.resolve(next.map((id) => ({ id, parentId: id, value: 2 })))
        await replacement.settled
        observe('settled', {
          calls: calls.map((keys) => [...keys]),
          readyOutcome: replacement.readyState.outcome,
          rows: readRows(),
          keyErrors: errors.size,
        })
      }, [
        () => held.resolve([]),
        () => controller.clear(),
        () => peer.clear(),
        () => subscription.unsubscribe(),
        () => peerSubscription.unsubscribe(),
        () => source.cleanup(),
      ])
    },
    check({ state, required }, trace, expected) {
      const reached = trace.some(
        (entry) => entry.checkpoint === 'reach' && entry.value === state,
      )
      if (!reached || (required !== undefined && required !== state))
        return violation(
          'failed demand beside completed coverage',
          'The generated history did not establish the named failed demand and completed peer coverage.',
          law,
          {
            actual: { state, required, reached },
            expected: { required: state, reached: true },
          },
        )
      for (const checkpoint of ['held', 'settled'] as const) {
        const actual = trace.find(
          (entry) => entry.checkpoint === checkpoint,
        )?.value
        if (JSON.stringify(actual) !== JSON.stringify(expected[checkpoint]))
          return violation(
            checkpoint,
            'Demand replacement changed completed backend coverage or did not wait for its own exact retry.',
            law,
            { actual, expected: expected[checkpoint] },
          )
      }
      return pass
    },
    calibrations: [
      ...states.flatMap((state) =>
        Array.from({ length: 5 }, (_, index) => ({
          name: `rejects missing ${state}/${index}`,
          law,
          history: { constructed: `${state}/${index}` },
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.filter((entry) => entry.checkpoint !== 'reach'),
        })),
      ),
      {
        name: 'rejects a wrong backend read history for completed demand',
        law,
        history: { constructed: `${states[0]}/0` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) =>
            entry.checkpoint === 'held' &&
            typeof entry.value === 'object' &&
            entry.value !== null
              ? { ...entry, value: { ...entry.value, calls: [] } }
              : entry,
          ),
      },
    ],
  })
}
