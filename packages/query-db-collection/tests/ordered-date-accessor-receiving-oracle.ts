/**
 * This oracle owns a native Query Collection's initial ordered window over a
 * semantically constant Date, checked on the completed public rows and on
 * the adapter's source demand when `preload()` settles. It owns
 * `src/query.ts` and `src/query-extensions.ts`, the `owns` list that
 * `refetch-ordered-prefix-oracle.test.ts` passes.
 *
 * ```ts
 * live.preload() // → the completed public rows equal the timestamp model's initial window
 *                // → no exact source demand repeats, when the order term is a nested getter that returns a fresh Date
 * ```
 *
 * Native Query Collections must settle the same constant-Date initial window
 * that the primary ordered-work oracle judges. Query static/function keys,
 * QueryObserver application and built DB loading supply this receiving path.
 * The shared model uses authored timestamps; the shared check rejects repeated
 * semantic adapter demand and compares the completed public rows.
 *
 * Each requested width exceeds the fixed one-row provider. A nested pure getter
 * returns a fresh standard Date; a stored-Date control keeps its instance.
 * Actual descriptors on the applied source base prove which premise survived
 * Query caching and Collection enrichment. The Query adapter's load promise,
 * rather than its queryFn return, establishes applied settlement.
 *
 * A repeated adapter entry is held before Query cache reuse can hide it. This
 * observation is source demand, not a duplicate-network-request assertion.
 * Empty cursor answers are measured; no particular continuation shape is owed.
 * Inner load/unload identities validate the duplicate gate at teardown; those
 * fixture facts establish no broader product ownership-coverage claim.
 * Limits: one-row controlled provider, finite Dates, numeric keys, both orders,
 * widths2/3 and static/function keys. No real network, mutation or Effect claim.
 */
import fc from 'fast-check'
import { QueryClient } from '@tanstack/query-core'
import {
  BasicIndex,
  createCollection,
  createLiveQueryCollection,
  getLoadSubsetDemandKey,
} from '@tanstack/db'
import { queryCollectionOptions } from '../src/query'
import { createDeferred } from '../../db/src/deferred.js'
import { oracleProperty } from '../../db/tests/oracle-config.js'
import {
  checkDateAccessor,
  dateAccessorState,
  dateRequestKey,
  evaluateDateRequest,
  hasDateConstant,
  modelDateAccessor,
} from '../../db/tests/query/ordered-date-accessor-oracle.js'
import type { DateAccessorRow } from '../../db/tests/query/ordered-date-accessor-oracle.js'
import type { Observation, Verdict } from '../../db/tests/oracle-config.js'
import type { QueryKey } from '@tanstack/query-core'
import type { LoadSubsetOptions } from '@tanstack/db'

const history = fc.record({
  milliseconds: fc.integer({ min: -1_000_000, max: 1_000_000 }),
  id: fc.integer({ min: -40, max: 40 }),
  direction: fc.constantFrom('asc' as const, 'desc' as const),
  fresh: fc.boolean(),
  width: fc.constantFrom(2 as const, 3 as const),
  keyMode: fc.constantFrom('static' as const, 'function' as const),
})
type History = typeof history extends fc.Arbitrary<infer H> ? H : never
const state = (h: Pick<History, 'keyMode' | 'width' | 'direction' | 'fresh'>) =>
  `native Query ${h.keyMode} ${dateAccessorState(h)}`
const routes = (['static', 'function'] as const).flatMap((keyMode) =>
  ([2, 3] as const).flatMap((width) =>
    (['asc', 'desc'] as const).flatMap((direction) =>
      [false, true].map((fresh) => ({ keyMode, width, direction, fresh })),
    ),
  ),
)
const constructions = routes.map((route) => ({
  name: state(route),
  enters: [state(route), dateAccessorState(route)],
  build: (base: History): History => ({ ...base, ...route }),
}))
let sequence = 0

async function drive(
  h: History,
  observe: (cut: string, value: unknown) => void,
) {
  const duplicate = createDeferred<void>()
  const releaseDuplicate = createDeferred<void>()
  const stored = new Date(h.milliseconds)
  const data: DateAccessorRow['data'] = h.fresh
    ? (Object.defineProperty({}, 'rank', {
        enumerable: true,
        get: () => new Date(h.milliseconds),
      }) as DateAccessorRow['data'])
    : { rank: stored }
  Object.freeze(data)
  const row = Object.freeze({ id: h.id, data })
  const seen = new Set<string>()
  let stopping = false
  let functionKeyCalls = 0
  let providerCalls = 0
  const facts = {
    orderedSeen: false,
    boundarySeen: false,
    underfilledInitialAnswer: false,
    emptyCursorAnswer: false,
    nativeAdapterEntries: 0,
  }
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
    },
  })
  const id = `native-date-accessor-${sequence++}`
  const queryOptions = queryCollectionOptions<
    DateAccessorRow,
    unknown,
    QueryKey,
    number
  >({
    id,
    getKey: (value) => value.id,
    queryClient: client,
    queryKey:
      h.keyMode === 'function'
        ? (request) => {
            functionKeyCalls++
            const demand = getLoadSubsetDemandKey(request)
            return demand === undefined ? [id] : [id, demand]
          }
        : [id],
    queryFn: ({ meta }) => {
      const request = meta!.loadSubsetOptions!
      providerCalls++
      // This provider computes the complete exact answer. Neither an installed
      // row count nor the loader's boundary state supplies its result.
      let answer = [row].filter(
        (value) =>
          (!request.where ||
            evaluateDateRequest(request.where, value) === true) &&
          (!request.cursor ||
            evaluateDateRequest(request.cursor.whereFrom, value) === true),
      )
      const offset = request.cursor ? 0 : (request.offset ?? 0)
      answer = answer.slice(
        offset,
        request.limit === undefined ? undefined : offset + request.limit,
      )
      facts.underfilledInitialAnswer ||=
        request.cursor === undefined &&
        request.orderBy?.length === 1 &&
        request.limit === h.width &&
        answer.length === 1
      if (request.cursor && answer.length === 0) {
        facts.emptyCursorAnswer = true
        observe('complete empty cursor answer supplied', {
          key: dateRequestKey(request),
          limit: request.limit,
          offset: request.offset,
          rows: 0,
        })
      }
      observe('native Query provider answer', {
        key: dateRequestKey(request),
        rows: answer.length,
      })
      return answer
    },
    syncMode: 'on-demand',
    autoIndex: 'eager',
    defaultIndexType: BasicIndex,
    defaultStringCollation: { stringSort: 'lexical' },
  })
  const start = queryOptions.sync.sync
  const source = createCollection({
    ...queryOptions,
    sync: {
      ...queryOptions.sync,
      sync(operations) {
        const result = start(operations)
        if (
          typeof result !== 'object' ||
          typeof result.loadSubset !== 'function'
        )
          throw new Error('Native Query did not install its subset adapter')
        const load = result.loadSubset
        // The outer duplicate gate can own an accepted core acquisition while
        // Query has not yet received it. Only forwarded exact options own an
        // inner Query acquisition that its unload callback can release.
        const forwarded = new WeakSet<LoadSubsetOptions>()
        const identities = new WeakMap<LoadSubsetOptions, number>()
        let nextIdentity = 0
        const identity = (request: LoadSubsetOptions) => {
          let found = identities.get(request)
          if (found === undefined) {
            found = nextIdentity++
            identities.set(request, found)
          }
          return found
        }
        const acquire = (request: LoadSubsetOptions) => {
          // Install this fact before adapter code can release reentrantly or
          // throw; either case still receives its own unload opportunity.
          forwarded.add(request)
          observe('native Query inner load', { requestId: identity(request) })
          return load.call(result, request)
        }
        return {
          ...result,
          loadSubset(request: LoadSubsetOptions) {
            facts.nativeAdapterEntries++
            const key = dateRequestKey(request)
            const repeated = seen.has(key)
            const firstOrder = request.orderBy?.[0]
            facts.orderedSeen ||=
              request.orderBy?.length === 1 &&
              firstOrder?.expression.type === 'ref' &&
              firstOrder.expression.path.join('.') === 'data.rank' &&
              firstOrder.compareOptions.direction === h.direction &&
              request.limit === h.width &&
              request.cursor === undefined
            facts.boundarySeen ||=
              request.where !== undefined &&
              request.orderBy === undefined &&
              request.limit === undefined &&
              request.cursor === undefined &&
              hasDateConstant(request.where, h.milliseconds) &&
              evaluateDateRequest(request.where, row) === true
            observe('actual adapter demand', { key, repeated })
            if (!repeated) {
              seen.add(key)
              return acquire(request)
            }
            duplicate.resolve(undefined)
            return releaseDuplicate.promise.then(() => {
              if (stopping || request.signal?.aborted)
                throw new DOMException('Date history cleanup', 'AbortError')
              const completion = acquire(request)
              return completion === true ? undefined : completion
            })
          },
          unloadSubset(request: LoadSubsetOptions) {
            const delegates = forwarded.delete(request)
            const requestId = identity(request)
            observe('native Query outer unload', { requestId, delegates })
            if (delegates && result.unloadSubset) {
              observe('native Query inner unload', { requestId })
              result.unloadSubset.call(result, request)
            }
          },
        }
      },
    },
  })
  const live = createLiveQueryCollection((q) =>
    q
      .from({ row: source })
      .orderBy(({ row: value }) => value.data.rank, h.direction)
      .limit(h.width)
      .select(({ row: value }) => ({ id: value.id, rank: value.data.rank })),
  )
  let preload: Promise<unknown> | undefined
  let primary: { error: unknown } | undefined
  try {
    preload = live.preload()
    const settled = preload.then(
      () => ({ kind: 'settled' as const, outcome: 'fulfilled' as const }),
      (error: unknown) => ({
        kind: 'settled' as const,
        outcome: 'rejected' as const,
        error: String(error),
      }),
    )
    const cut = await Promise.race([
      settled,
      duplicate.promise.then(() => ({ kind: 'duplicate' as const })),
    ])
    observe('selected public cut', cut)
    const base = source.base.get(h.id)
    const descriptor =
      base && Object.getOwnPropertyDescriptor(base.data, 'rank')
    const first = base?.data.rank
    const second = base?.data.rank
    const standardDates =
      first instanceof Date &&
      second instanceof Date &&
      Object.getPrototypeOf(first) === Date.prototype &&
      Object.getPrototypeOf(second) === Date.prototype
    const equalValue =
      standardDates &&
      first.getTime() === h.milliseconds &&
      second.getTime() === h.milliseconds
    const formRetained =
      !!descriptor &&
      (h.fresh
        ? typeof descriptor.get === 'function' && first !== second
        : descriptor.get === undefined && first === stored && second === stored)
    observe('installed Date value', {
      equalValue,
      formRetained,
      orderedSeen: facts.orderedSeen,
      boundarySeen: facts.boundarySeen,
      freshIdentity: first !== second,
      requestedWidth: h.width,
      underfilledInitialAnswer: facts.underfilledInitialAnswer,
      emptyCursorAnswer: facts.emptyCursorAnswer,
    })
    const native = {
      keyMode: h.keyMode,
      functionKeyCalls,
      providerCalls,
      nativeAdapterEntries: facts.nativeAdapterEntries,
    }
    observe('native Query receiver', native)
    if (
      equalValue &&
      formRetained &&
      facts.orderedSeen &&
      facts.boundarySeen &&
      facts.underfilledInitialAnswer
    ) {
      observe('reach', dateAccessorState(h))
      if (
        providerCalls > 0 &&
        facts.nativeAdapterEntries > 0 &&
        (h.keyMode === 'static' ? functionKeyCalls === 0 : functionKeyCalls > 0)
      )
        observe('reach', state(h))
    }
    if (facts.emptyCursorAnswer)
      observe(
        'reach',
        `${state(h)} after a complete empty cursor answer was supplied`,
      )
    observe(
      'completed public rows',
      live.toArray.map(({ id: key, rank }) => ({
        id: key,
        rank: rank.getTime(),
      })),
    )
    observe('driver completed', true)
  } catch (error) {
    primary = { error }
  }
  stopping = true
  releaseDuplicate.resolve(undefined)
  const errors: Array<unknown> = []
  for (const cleanup of [
    () => live.cleanup(),
    () => source.cleanup(),
    () => client.clear(),
    () => preload?.catch(() => undefined),
  ]) {
    try {
      await cleanup()
    } catch (error) {
      errors.push(error)
    }
  }
  if (primary) {
    if (errors.length)
      throw new AggregateError(
        [primary.error, ...errors],
        'Native Date history and cleanup failed',
        { cause: primary.error },
      )
    throw primary.error
  }
  if (errors.length)
    throw new AggregateError(errors, 'Native Date history cleanup failed')
}

function check(
  h: History,
  observations: ReadonlyArray<Observation>,
  expected: ReturnType<typeof modelDateAccessor>,
): Verdict {
  const primary = checkDateAccessor(h, observations, expected)
  if (primary.kind === 'violation') return primary
  // A receiving fixture must not unload an inner Query acquisition that its
  // gate never forwarded, or hide a cleanup leak with client.clear(). These
  // exact adapter identities are fixture facts, independent of window truth.
  const acquired = new Set<number>()
  for (const entry of observations) {
    if (entry.checkpoint === 'native Query inner load') {
      acquired.add((entry.value as { requestId: number }).requestId)
    } else if (entry.checkpoint === 'native Query inner unload') {
      const requestId = (entry.value as { requestId: number }).requestId
      if (!acquired.delete(requestId))
        return {
          kind: 'violation',
          law: 'native Query receiving premise',
          checkpoint: entry.checkpoint,
          difference: `Query unloaded request ${requestId} without its own acquisition`,
        }
    }
  }
  if (acquired.size)
    return {
      kind: 'violation',
      law: 'native Query receiving premise',
      checkpoint: 'native Query inner unload',
      difference: `Query acquisitions were not unloaded: ${JSON.stringify([...acquired])}`,
    }
  if (
    !observations.some(
      (entry) => entry.checkpoint === 'reach' && entry.value === state(h),
    )
  )
    return {
      kind: 'violation',
      law: 'constructed reach',
      checkpoint: 'native Query receiver',
      difference: `No native ${h.keyMode} Query/accessor witness for ${state(h)}`,
    }
  return primary
}

export function registerNativeDateAccessorHistories(options: {
  owns: ReadonlyArray<string>
}): void {
  oracleProperty({
    id: 'query-db.date-accessor-exhaustion',
    law: {
      statement:
        'A semantically constant nested Date value settles its initial ordered window without repeating an exact source demand.',
      authority:
        'ordered-work.work-underfilled-source distinct-request judgment; ARCHITECTURE.md Ordered requests and Atomic window publication; ordered-pagination-contract-2026-11-30.',
      limits:
        'Native Query static/function keys with a complete controlled one-row provider, indexed windows widths2/3, pure nested getter versus stored standard finite Date, numeric keys and both directions. Real Query adapter applied settlement; no network, mutation, arbitrary accessor side effect, transfer-volume or framework claim.',
    },
    owns: options.owns,
    histories: {
      arbitrary: history,
      runs: 8,
      fixedSeeds: [20261201],
      fixed: (['static', 'function'] as const).map((keyMode) => ({
        name: `${keyMode}: fresh nested Date underfilled at timestamp zero`,
        history: {
          milliseconds: 0,
          id: 0,
          direction: 'asc' as const,
          fresh: true,
          width: 2 as const,
          keyMode,
        },
      })),
      states: [...new Set(constructions.flatMap(({ enters }) => enters))],
      constructed: constructions,
      measured: routes.map(
        (route) =>
          `${state(route)} after a complete empty cursor answer was supplied`,
      ),
    },
    model: modelDateAccessor,
    driver: drive,
    check,
    calibrations: [
      {
        name: 'rejects unloading an acquisition the native gate never forwarded',
        history: { constructed: constructions[0]!.name },
        law: 'native Query receiving premise',
        corrupt: (trace) => [
          ...trace,
          { checkpoint: 'native Query inner unload', value: { requestId: -1 } },
        ],
      },
      {
        name: 'rejects a repeated exact Date demand',
        history: { constructed: constructions[0]!.name },
        law: 'distinct ordered source demand',
        corrupt: (trace) => [
          ...trace,
          {
            checkpoint: 'actual adapter demand',
            value: { key: 'calibrated exact demand', repeated: true },
          },
        ],
      },
      ...constructions.flatMap(({ name, enters }) =>
        enters.map((requiredState) => ({
          name: `rejects missing ${requiredState} in ${name}`,
          history: { constructed: name },
          law: 'constructed reach',
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.filter(
              (entry) =>
                entry.checkpoint !== 'reach' || entry.value !== requiredState,
            ),
        })),
      ),
    ],
    timeout: 30_000,
  })
}
