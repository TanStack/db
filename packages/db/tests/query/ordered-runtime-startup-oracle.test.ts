// @vitest-environment node
import { vi } from 'vitest'
import { differs, oracleProperty, pass } from '../oracle-config.js'
import { withOracleCleanup } from '../oracle-cleanup.js'
import { createDeferred } from '../../src/deferred.js'
import type { InitialQueryBuilder } from '../../src/query/builder/index.js'
import type { Observation, Verdict } from '../oracle-config.js'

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

/**
 * The synchronous initial cut depends on whether the loader is available,
 * not on test order or a production cache getter. The host below holds or
 * finishes the real module delivery before the subscription starts. Two rows
 * and literal/Promise adapter answers distinguish both sides of the cut.
 * The same model and comparison judge call-return before the driver awaits
 * preload: a missing synchronous publication can keep preload unfinished.
 */
type InitialCutHistory = {
  temperature: 'cold' | 'warm'
  settlement: 'synchronous' | 'promise'
}

function modelInitialCut({ temperature, settlement }: InitialCutHistory) {
  return {
    immediate:
      temperature === 'warm' && settlement === 'synchronous'
        ? { rows: [1, 2], status: 'ready' }
        : { rows: [], status: 'loading' },
    settled: { rows: [1, 2], status: 'ready' },
  }
}

function checkInitialCut(
  trace: ReadonlyArray<Observation>,
  expected: Partial<ReturnType<typeof modelInitialCut>>,
): Verdict {
  for (const [checkpoint, value] of Object.entries(expected)) {
    const mismatch = differs(
      checkpoint,
      'initial ordered cut',
      trace.find((entry) => entry.checkpoint === checkpoint)?.value,
      value,
    )
    if (mismatch) return mismatch
  }
  return pass
}

oracleProperty({
  id: 'ordered-runtime.initial-cut',
  law: {
    statement:
      'A held cold loader defers initial publication; an available loader drains a literal initial acquisition synchronously, while a Promise acquisition remains asynchronous.',
    authority:
      'Live-query architecture, Initial readiness, synchronous initial observation cut, and the 2026-11-28 cold-loader decision.',
    limits:
      'One unindexed on-demand numeric source and a two-row ordered live query. Explicit cold and warm module delivery, literal or Promise acquisition, no window movement or repair.',
  },
  // Initial graph admission determines this cut. File ownership includes the
  // builder's field initializers, which have no method-level gap selector.
  owns: [
    'src/query/live/collection-subscriber.ts',
    'src/query/live/on-demand-runtime.ts',
    'src/query/live/collection-config-builder.ts',
  ],
  histories: {
    enumerated: (['cold', 'warm'] as const).flatMap((temperature) =>
      (['synchronous', 'promise'] as const).map((settlement) => ({
        temperature,
        settlement,
      })),
    ),
    states: ['cold loader', 'warm loader'],
  },
  model: modelInitialCut,
  async driver(history, observe) {
    const { temperature, settlement } = history
    vi.resetModules()
    const { createCollection, createLiveQueryCollection } =
      await import('../../src/index.js')
    const { loadOnDemandRuntime } =
      await import('../../src/query/live/on-demand-runtime.js')
    const requested = createDeferred<void>()
    const deliver = createDeferred<void>()
    const deliveries: Array<unknown> = []
    vi.doMock(
      '../../src/query/live/ordered-source-loader.js',
      async (original) => {
        requested.resolve()
        await deliver.promise
        const runtime = await original()
        deliveries.push(runtime)
        return runtime
      },
    )
    let loaded = false
    const source = createCollection<{ id: number; rank: number }>({
      getKey: (row) => row.id,
      syncMode: 'on-demand',
      autoIndex: 'off',
      sync: {
        sync: ({ begin, write, commit, markReady }) => {
          markReady()
          return {
            loadSubset() {
              if (!loaded) {
                loaded = true
                begin()
                write({ type: 'insert', value: { id: 1, rank: 1 } })
                write({ type: 'insert', value: { id: 2, rank: 2 } })
                commit()
              }
              return settlement === 'synchronous' ? true : Promise.resolve()
            },
          }
        },
      },
    })
    const live = createLiveQueryCollection({
      query: (q) =>
        q
          .from({ row: source })
          .orderBy(({ row }) => row.rank)
          .limit(2),
    })
    try {
      await requested.promise
      if (temperature === 'warm') {
        deliver.resolve()
        await loadOnDemandRuntime()
      }
      observe('reach', deliveries.length > 0 ? 'warm loader' : 'cold loader')
      const preload = live.preload()
      // Cleanup after an immediate mismatch rejects this unfinished preload.
      // Observe that rejection without replacing the recorded model mismatch.
      void preload.catch(() => {})
      const immediate = {
        checkpoint: 'immediate',
        value: {
          rows: live.toArray.map((row) => row.id),
          status: live.status,
        },
      }
      observe(immediate.checkpoint, immediate.value)
      // Judge the call-return cut before waiting for the work it can reject.
      // The property's full check reports this same recorded violation.
      if (
        checkInitialCut([immediate], {
          immediate: modelInitialCut(history).immediate,
        }).kind === 'violation'
      ) {
        return
      }
      deliver.resolve()
      await preload
      observe('settled', {
        rows: live.toArray.map((row) => row.id),
        status: live.status,
      })
    } finally {
      deliver.resolve()
      vi.doUnmock('../../src/query/live/ordered-source-loader.js')
      await live.cleanup()
      await source.cleanup()
    }
  },
  check: (_history, trace, expected) => checkInitialCut(trace, expected),
  calibrations: [
    {
      name: 'rejects asynchronous settlement with an available literal loader',
      history: { enumerated: 2 },
      law: 'initial ordered cut',
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === 'immediate'
            ? { ...entry, value: { rows: [], status: 'loading' } }
            : entry,
        ),
    },
    {
      name: 'rejects publication before the cold loader arrives',
      history: { enumerated: 0 },
      law: 'initial ordered cut',
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === 'immediate'
            ? { ...entry, value: { rows: [1, 2], status: 'ready' } }
            : entry,
        ),
    },
  ],
})

/**
 * A window operation started during cold loader admission has the same
 * publication obligation as one started with an available loader. It cannot
 * advance getWindow or settle until its completed window is public. Cleanup
 * aborts unfinished operations; a completed literal operation stays complete.
 * The held host module and provider are independent boundaries. Superseding
 * moves must settle on the last requested window after their shared work.
 */
const startupWindowHistories = (['cold', 'warm'] as const).flatMap(
  (temperature) =>
    (temperature === 'cold'
      ? (['success', 'refusal'] as const)
      : (['success'] as const)
    ).flatMap((outcome) =>
      (['synchronous', 'asynchronous'] as const).flatMap((settlement) =>
        [false, true].flatMap((retired) =>
          [false, true].map((superseded) => ({
            temperature,
            outcome,
            settlement,
            retired,
            superseded,
          })),
        ),
      ),
    ),
)
const startupWindowState = (h: (typeof startupWindowHistories)[number]) =>
  `${h.temperature} ${h.outcome} ${h.settlement} ${h.retired ? 'retired' : 'active'} ${h.superseded ? 'superseded' : 'single'}`

oracleProperty({
  id: 'ordered-runtime.window-startup',
  law: {
    statement:
      'A window move joins pending loader startup and acquisition until publication. Startup refusal or cleanup rejects unfinished moves without advancing their settled window.',
    authority:
      'ARCHITECTURE.md: Atomic window publication, cleanup, and the approved cold initial cut.',
    limits:
      'One unindexed numeric source, cold/warm actual module delivery, literal/Promise provider answers, one or two window moves, module refusal and cleanup before release.',
  },
  owns: [
    'src/query/live/collection-subscriber.ts',
    'src/query/live/collection-config-builder.ts#CollectionConfigBuilder.setWindow',
  ],
  histories: {
    enumerated: startupWindowHistories,
    states: startupWindowHistories.map(startupWindowState),
  },
  model(h) {
    const mayCompleteImmediately =
      h.temperature === 'warm' && h.settlement === 'synchronous'
    const limits = h.superseded ? [2, 3] : [2]
    const last = limits.at(-1)!
    // The initial synchronous cut does not impose synchronous explicit moves.
    // Accept either scheduling choice, but each choice owes a coherent window.
    return (mayCompleteImmediately ? [false, true] : [false]).map(
      (immediate) => ({
        immediate: {
          literal: limits.map(() => immediate),
          rows: immediate
            ? [1, 2, 3].slice(0, last)
            : mayCompleteImmediately
              ? [1]
              : [],
          window: { offset: 0, limit: immediate ? last : 1 },
        },
        ...(h.settlement === 'asynchronous' &&
          !h.retired &&
          h.outcome === 'success' && {
            'before provider': {
              completed: limits.map(() => false),
              rows: [],
              window: { offset: 0, limit: 1 },
            },
          }),
        settlements: limits.map((limit) =>
          immediate || (!h.retired && h.outcome === 'success')
            ? {
                outcome: 'fulfilled',
                rows: [1, 2, 3].slice(0, immediate ? limit : last),
                window: { offset: 0, limit: immediate ? limit : last },
              }
            : { outcome: h.retired ? 'abort' : 'module refusal' },
        ),
      }),
    )
  },
  async driver(h, observe) {
    vi.resetModules()
    const { createCollection, createLiveQueryCollection } =
      await import('../../src/index.js')
    const { loadOnDemandRuntime } =
      await import('../../src/query/live/on-demand-runtime.js')
    const requested = createDeferred<void>()
    const deliver = createDeferred<void>()
    const delivered = createDeferred<void>()
    const provider = createDeferred<void>()
    const providerStarted = createDeferred<void>()
    const hostEvents: Array<'success' | 'refusal'> = []
    const refusal = new Error('window startup module refusal')
    vi.doMock(
      '../../src/query/live/ordered-source-loader.js',
      async (original) => {
        requested.resolve()
        try {
          await deliver.promise
          const module = await original()
          hostEvents.push('success')
          return module
        } catch (error) {
          hostEvents.push('refusal')
          throw error
        } finally {
          delivered.resolve()
        }
      },
    )
    const truth = [
      { id: 1, rank: 1 },
      { id: 2, rank: 2 },
      { id: 3, rank: 3 },
    ]
    const source = createCollection<{ id: number; rank: number }>({
      getKey: (row) => row.id,
      syncMode: 'on-demand',
      autoIndex: 'off',
      sync: {
        sync({ markReady, begin, write, commit }) {
          markReady()
          return {
            loadSubset(options) {
              providerStarted.resolve()
              const supply = () => {
                if (options.signal?.aborted) return
                begin()
                for (const row of truth.slice(0, options.limit ?? truth.length))
                  write({
                    type: source.has(row.id) ? 'update' : 'insert',
                    value: row,
                  })
                commit()
              }
              if (h.settlement === 'asynchronous')
                return provider.promise.then(supply)
              supply()
              return true
            },
          }
        },
      },
    })
    const live = createLiveQueryCollection((q) =>
      q
        .from({ row: source })
        .orderBy(({ row }) => row.rank)
        .limit(1),
    )
    return withOracleCleanup(async () => {
      await requested.promise
      if (h.temperature === 'warm') {
        deliver.resolve()
        await loadOnDemandRuntime()
      }
      const temperature = hostEvents.includes('success') ? 'warm' : 'cold'
      const preload = live.preload().catch(() => {})
      const settlements: Array<unknown> = []
      const literal: Array<boolean> = []
      const waits: Array<Promise<void>> = []
      const snapshot = () => ({
        outcome: 'fulfilled',
        rows: live.toArray.map((row) => row.id),
        window: live.utils.getWindow(),
      })
      for (const limit of h.superseded ? [2, 3] : [2]) {
        const index = literal.length
        try {
          const result = live.utils.setWindow({ limit })
          literal.push(result === true)
          if (result === true) settlements[index] = snapshot()
          else
            waits.push(
              result.then(
                () => {
                  settlements[index] = snapshot()
                },
                (error: unknown) => {
                  const failure = error as Error
                  settlements[index] = {
                    outcome:
                      failure.name === 'AbortError'
                        ? 'abort'
                        : failure === refusal || failure.cause === refusal
                          ? 'module refusal'
                          : String(error),
                  }
                },
              ),
            )
        } catch (error) {
          literal.push(false)
          settlements[index] = { outcome: String(error) }
        }
      }
      observe('immediate', {
        literal,
        rows: live.toArray.map((row) => row.id),
        window: live.utils.getWindow(),
      })
      if (h.retired) await live.cleanup()
      const retired = live.status === 'cleaned-up'
      if (h.outcome === 'refusal') deliver.reject(refusal)
      else deliver.resolve()
      await delivered.promise
      if (
        h.settlement === 'asynchronous' &&
        !h.retired &&
        h.outcome === 'success'
      ) {
        await providerStarted.promise
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
        observe('before provider', {
          completed: literal.map(
            (_result, index) => settlements[index] !== undefined,
          ),
          rows: live.toArray.map((row) => row.id),
          window: live.utils.getWindow(),
        })
      }
      provider.resolve()
      await Promise.all([preload, ...waits])
      observe(
        'reach',
        startupWindowState({
          ...h,
          temperature,
          retired,
          outcome: hostEvents.includes('refusal') ? 'refusal' : 'success',
        }),
      )
      observe('settlements', settlements)
    }, [
      () => {
        deliver.resolve()
        provider.resolve()
        vi.doUnmock('../../src/query/live/ordered-source-loader.js')
      },
      () => live.cleanup(),
      () => source.cleanup(),
    ])
  },
  check(_h, trace, allowed) {
    const compare = (expected: (typeof allowed)[number]) => {
      for (const [cut, value] of Object.entries(expected)) {
        const mismatch = differs(
          cut,
          'window startup publication',
          trace.find((entry) => entry.checkpoint === cut)?.value,
          value,
        )
        if (mismatch) return mismatch
      }
      return pass
    }
    if (allowed.some((expected) => compare(expected) === pass)) return pass
    return compare(allowed[0]!)
  },
  calibrations: [
    {
      name: 'rejects a cold move that announces completion before delivery',
      history: { enumerated: 0 },
      law: 'window startup publication',
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === 'immediate'
            ? {
                ...entry,
                value: {
                  literal: [true],
                  rows: [],
                  window: { offset: 0, limit: 2 },
                },
              }
            : entry,
        ),
    },
    {
      name: 'rejects completion after import while the provider still waits',
      history: { enumerated: 4 },
      law: 'window startup publication',
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === 'before provider'
            ? {
                ...entry,
                value: {
                  completed: [true],
                  rows: [],
                  window: { offset: 0, limit: 2 },
                },
              }
            : entry,
        ),
    },
  ],
})
