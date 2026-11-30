// @vitest-environment node
import { vi } from 'vitest'
import { differs, oracleProperty, pass } from '../oracle-config.js'
import { createDeferred } from '../../src/deferred.js'
import type { InitialQueryBuilder } from '../../src/query/builder/index.js'

/**
 * A failed required runtime is an initial acquisition failure. The ordered
 * Effect reports it once and releases its source before its first publication.
 * A live query's preload rejects. Either receiver can start again after the
 * host can import the module. Partial provider rows never decide this cut.
 *
 * The driver delays the module, holds every provider read at admission, and
 * then either rejects the import or retires the consumer. The model uses
 * consumer lifetime and whether the failure reached that consumer.
 */
const receivers = ['effect', 'live query', 'speculation alone'] as const
const histories = receivers.flatMap((receiver) =>
  (receiver === 'speculation alone' ? [true] : [false, true]).flatMap(
    (retired) =>
      [false, true].map((delayedRetry) => ({
        receiver,
        retired,
        delayedRetry,
      })),
  ),
)

oracleProperty({
  id: 'ordered-runtime.startup',
  law: {
    statement:
      'A required cold loader failure terminates initial readiness and is observable once. A retired consumer receives no late failure, and a new consumer can start after import becomes available.',
    authority:
      'Live-query materialization architecture, Initial readiness and normative law 16.',
    limits:
      'A held module import, a controlled on-demand provider, an ordered window without an index, and independent consumers before and after failure.',
  },
  owns: [
    'src/query/live/on-demand-runtime.ts#loadOnDemandRuntime',
    'src/query/effect.ts',
  ],
  histories: { enumerated: histories, states: [...receivers] },
  model: ({ receiver, retired }) => ({
    failure: {
      evidence: retired ? 'retired' : 'module refusal',
      effectErrors: receiver === 'effect' ? Number(!retired) : undefined,
      effectDisposed: receiver === 'effect' ? true : undefined,
      effectSubscriptions: receiver === 'effect' ? 0 : undefined,
      publications: 0,
      providerCalls: 0,
    },
    restart: { rows: [1], providerStarted: true },
  }),
  async driver({ receiver, retired, delayedRetry }, observe) {
    vi.resetModules()
    const { createCollection, createEffect, createLiveQueryCollection } =
      await import('../../src/index.js')
    const requested = createDeferred<void>()
    const deliver = createDeferred<void>()
    vi.doMock(
      '../../src/query/live/ordered-source-loader.js',
      async (original) => {
        requested.resolve()
        await deliver.promise
        return original()
      },
    )
    const failure = new Error('ordered loader refused')
    let providerCalls = 0
    const source = createCollection<{ id: number; rank: number }>({
      getKey: ({ id }) => id,
      syncMode: 'on-demand',
      sync: {
        sync: ({ begin, commit, markReady, write }) => {
          markReady()
          return {
            loadSubset() {
              if (providerCalls++ === 0) {
                begin()
                write({ type: 'insert', value: { id: 1, rank: 1 } })
                commit()
              }
              return true
            },
          }
        },
      },
    })
    const query = (q: InitialQueryBuilder) =>
      q
        .from({ row: source })
        .orderBy(({ row }) => row.rank)
        .limit(1)
    let publications = 0
    let effectErrors = 0
    let evidence = 'pending'
    const effect =
      receiver === 'effect'
        ? createEffect({
            query,
            onEnter: () => {
              publications++
            },
            onSourceError: (error) => {
              effectErrors++
              evidence =
                error === failure || error.cause === failure
                  ? 'module refusal'
                  : String(error)
            },
          })
        : undefined
    const live =
      receiver === 'live query' ? createLiveQueryCollection(query) : undefined
    void live?.preload().catch((error) => {
      if (!retired)
        evidence =
          error === failure || error.cause === failure
            ? 'module refusal'
            : String(error)
    })
    let cleanupRetry: (() => Promise<void>) | undefined
    try {
      await requested.promise
      if (retired) {
        await effect?.dispose()
        await live?.cleanup()
        evidence = 'retired'
      }
      deliver.reject(failure)
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      observe('reach', receiver)
      observe('failure', {
        evidence,
        effectErrors: effect ? effectErrors : undefined,
        effectDisposed: effect?.disposed,
        effectSubscriptions: effect ? source.subscribers.length : undefined,
        publications,
        providerCalls,
      })
      // Only the host changes. Keep the same core module and loader cache.
      vi.doUnmock('../../src/query/live/ordered-source-loader.js')
      await live?.cleanup()
      await effect?.dispose()
      if (delayedRetry) {
        vi.doMock(
          '../../src/query/live/ordered-source-loader.js',
          async (original) => {
            // A healthy delivery can take longer than an event-loop turn.
            await new Promise<void>((resolve) => setTimeout(resolve, 75))
            return original()
          },
        )
      }
      const retry = createLiveQueryCollection(query)
      cleanupRetry = () => retry.cleanup()
      const completed = await retry.preload().then(
        () => true,
        () => false,
      )
      observe('restart', {
        rows: completed ? retry.toArray.map(({ id }) => id) : [],
        providerStarted: providerCalls > 0,
      })
    } finally {
      deliver.resolve()
      vi.doUnmock('../../src/query/live/ordered-source-loader.js')
      await effect?.dispose()
      await cleanupRetry?.()
      await live?.cleanup()
      await source.cleanup()
    }
  },
  check(_history, trace, expected) {
    for (const [checkpoint, value] of Object.entries(expected)) {
      const mismatch = differs(
        checkpoint,
        'ordered runtime startup',
        trace.find((entry) => entry.checkpoint === checkpoint)?.value,
        value,
      )
      if (mismatch) return mismatch
    }
    return pass
  },
})
