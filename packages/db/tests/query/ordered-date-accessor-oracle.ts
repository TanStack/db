/**
 * This oracle owns the initial ordered window of a Date-ordered live query
 * over an indexed on-demand source, checked on the window that a successful
 * preload exposes and on the requests the source adapter receives. It owns
 * `src/query/live/ordered-source-loader.ts`, which
 * `ordered-work-oracle.property.test.ts` passes as `owns` when it registers
 * these histories.
 *
 * ```ts
 * createLiveQueryCollection((q) => q.from({ row }).orderBy(({ row }) => row.data.rank, direction).limit(width))
 * live.preload()      // → resolves with the model's complete window, for a stored Date or a nested getter that returns a fresh Date
 * loadSubset(request) // → never receives the same exact demand twice while the initial window settles
 * ```
 *
 * A fixed source must settle its initial ordered window without asking twice
 * for the same semantic demand. This extends the ordered-work owner's existing
 * distinct-request judgment to native indexed Collection loading with Dates.
 * The pagination model receives each Date's authored timestamp.
 *
 * A nested pure getter returns a fresh standard Date at one constant timestamp.
 * A stored-Date control shares every other production path. Source enrichment
 * copies the row root shallowly, so the nested getter survives installation.
 * Histories vary the timestamp, numeric key, direction and stored/getter form.
 * The original width-one property keeps its generator and eight-run budget.
 * A companion crosses widths two/three with the same one-row source, so an
 * underfilled initial answer can lead to an empty forward cursor answer.
 * Neither the source value nor the immutable request constants change.
 *
 * The controlled provider holds its first repeated demand before delivering its
 * answer. The check sees that actual adapter entry without relying on a timeout
 * or an unbounded request loop. A successful preload must expose the shared
 * model's complete window. Cleanup releases the hold and joins that preload.
 *
 * Limits: one-row, indexed on-demand source Collections, standard finite Dates,
 * numeric keys and both directions. This judges core loading through a controlled
 * conforming provider; it makes no native Query, framework, source-mutation,
 * arbitrary getter side-effect or transfer-volume claim.
 */
import { isDeepStrictEqual } from 'node:util'
import fc from 'fast-check'
import { createCollection } from '../../src/collection/index.js'
import { createLiveQueryCollection } from '../../src/query/live-query-collection.js'
import { BasicIndex } from '../../src/indexes/basic-index.js'
import { createDeferred } from '../../src/deferred.js'
import { oracleProperty } from '../oracle-config.js'
import { referenceWindowRows } from './pagination-model-oracle.js'
import type { BasicExpression } from '../../src/query/ir.js'
import type { LoadSubsetOptions } from '../../src/types.js'
import type { Calibration, Observation, Verdict } from '../oracle-config.js'

type Row = { id: number; data: { readonly rank: Date } }
const history = fc.record({
  milliseconds: fc.integer({ min: -1_000_000, max: 1_000_000 }),
  id: fc.integer({ min: -40, max: 40 }),
  direction: fc.constantFrom('asc' as const, 'desc' as const),
  fresh: fc.boolean(),
})
type History = (typeof history extends fc.Arbitrary<infer H> ? H : never) & {
  width?: 1 | 2 | 3
}
const routes = (['asc', 'desc'] as const).flatMap((direction) =>
  [false, true].map((fresh) => ({ direction, fresh })),
)
const state = (h: Pick<History, 'direction' | 'fresh' | 'width'>) =>
  `${h.width === undefined || h.width === 1 ? '' : `width ${h.width} `}${h.direction} ${h.fresh ? 'fresh nested Date getter' : 'stored Date'} acquired`
const constructions = routes.map((route) => ({
  name: state(route),
  enters: [state(route)],
  build: (base: History): History => ({ ...base, ...route }),
}))

// This record adds a width dimension only to the exhaustion companion. The
// original `history` above is untouched, including its field order and draws.
const exhaustionHistory = fc.record({
  milliseconds: fc.integer({ min: -1_000_000, max: 1_000_000 }),
  id: fc.integer({ min: -40, max: 40 }),
  direction: fc.constantFrom('asc' as const, 'desc' as const),
  fresh: fc.boolean(),
  width: fc.constantFrom(2 as const, 3 as const),
})
const exhaustionRoutes = ([2, 3] as const).flatMap((width) =>
  routes.map((route) => ({ ...route, width })),
)
const exhaustionConstructions = exhaustionRoutes.map((route) => ({
  name: state(route),
  enters: [state(route)],
  build: (base: History): History => ({ ...base, ...route }),
}))
const emptyCursorState = (h: Pick<History, 'direction' | 'fresh' | 'width'>) =>
  `${state(h)} after a complete empty cursor answer was supplied`

// The provider interprets actual request IR independently of the window model.
// Standard Date constants and source leaves compare by timestamp. Unsupported
// expressions reject the fixture rather than silently changing its premise.
function evaluate(expression: BasicExpression, row: Row): unknown {
  if (expression.type === 'val') return expression.value
  if (expression.type === 'ref') {
    if (expression.path.join('.') === 'data.rank') return row.data.rank
    if (expression.path.join('.') === 'id') return row.id
    throw new Error('Unsupported Date provider reference')
  }
  const args = expression.args.map((arg) => evaluate(arg, row))
  const scalar = (value: unknown) =>
    value instanceof Date ? value.getTime() : value
  const [left, right] = args.map(scalar)
  switch (expression.name) {
    case 'isNull':
      return args[0] === null
    case 'isUndefined':
      return args[0] === undefined
    case 'not':
      return args[0] == null ? null : !args[0]
    case 'and':
      return args.includes(false)
        ? false
        : args.some((value) => value == null)
          ? null
          : true
    case 'or':
      return args.includes(true)
        ? true
        : args.some((value) => value == null)
          ? null
          : false
    case 'eq':
      return left == null || right == null ? null : left === right
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      if (left == null || right == null) return null
      if (typeof left !== 'number' || typeof right !== 'number')
        throw new Error('Unsupported Date provider comparison')
      return expression.name === 'gt'
        ? left > right
        : expression.name === 'gte'
          ? left >= right
          : expression.name === 'lt'
            ? left < right
            : left <= right
    }
    default:
      throw new Error(
        `Unsupported Date provider expression: ${expression.name}`,
      )
  }
}

// Signals, subscription references and refetch control do not define demand.
// Standard Dates use their immutable scalar value rather than allocation identity.
function plain(value: unknown): unknown {
  if (value instanceof Date) return { dateMilliseconds: value.getTime() }
  if (Array.isArray(value)) return value.map(plain)
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, field]) => field !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, field]) => [key, plain(field)]),
    )
  return value
}
function requestKey(options: LoadSubsetOptions): string {
  const { where, orderBy, cursor, offset, limit } = options
  return JSON.stringify(plain({ where, orderBy, cursor, offset, limit }))
}
function hasDateConstant(
  expression: BasicExpression,
  milliseconds: number,
): boolean {
  if (expression.type === 'val')
    return (
      expression.value instanceof Date &&
      expression.value.getTime() === milliseconds
    )
  return (
    expression.type === 'func' &&
    expression.args.some((arg) => hasDateConstant(arg, milliseconds))
  )
}
let sequence = 0

// A standard Date orders by timestamp. The same primary pagination model
// judges the original full window and both exhausted underfilled windows.
function modelDateAccessor(h: History) {
  return referenceWindowRows(
    [{ id: h.id, rank: h.milliseconds }],
    h.direction,
    {
      offset: 0,
      limit: h.width ?? 1,
    },
  )
}

async function driveDateAccessor(
  h: History,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const duplicate = createDeferred<void>()
  const releaseDuplicate = createDeferred<void>()
  const stored = new Date(h.milliseconds)
  const data: Row['data'] = h.fresh
    ? (Object.defineProperty({}, 'rank', {
        enumerable: true,
        get: () => new Date(h.milliseconds),
      }) as Row['data'])
    : { rank: stored }
  Object.freeze(data)
  const row = Object.freeze({ id: h.id, data })
  const seen = new Set<string>()
  let installed = false
  let stopping = false
  const demandFacts = {
    orderedSeen: false,
    boundarySeen: false,
    underfilledInitialAnswer: false,
    emptyCursorAnswer: false,
  }
  const source = createCollection<Row, number>({
    id: `ordered-date-accessor-${sequence++}`,
    getKey: (value) => value.id,
    syncMode: 'on-demand',
    autoIndex: 'eager',
    defaultIndexType: BasicIndex,
    defaultStringCollation: { stringSort: 'lexical' },
    sync: {
      sync(operations) {
        operations.markReady()
        return {
          async loadSubset(request) {
            const key = requestKey(request)
            const repeated = seen.has(key)
            const firstOrder = request.orderBy?.[0]
            demandFacts.orderedSeen ||=
              request.orderBy?.length === 1 &&
              firstOrder?.expression.type === 'ref' &&
              firstOrder.expression.path.join('.') === 'data.rank' &&
              firstOrder.compareOptions.direction === h.direction &&
              request.limit === (h.width ?? 1) &&
              request.cursor === undefined
            demandFacts.boundarySeen ||=
              request.where !== undefined &&
              request.orderBy === undefined &&
              request.limit === undefined &&
              request.cursor === undefined &&
              hasDateConstant(request.where, h.milliseconds) &&
              evaluate(request.where, row) === true
            observe('actual adapter demand', { key, repeated })
            if (repeated) {
              duplicate.resolve(undefined)
              await releaseDuplicate.promise
            }
            if (stopping || request.signal?.aborted)
              throw new DOMException('Date history cleanup', 'AbortError')
            seen.add(key)
            let answer = [row].filter(
              (value) =>
                (!request.where || evaluate(request.where, value) === true) &&
                (!request.cursor ||
                  evaluate(request.cursor.whereFrom, value) === true),
            )
            // One source row makes every requested order total. Offset and
            // limit still constrain the complete answer to that exact demand.
            const offset = request.cursor ? 0 : (request.offset ?? 0)
            answer = answer.slice(
              offset,
              request.limit === undefined ? undefined : offset + request.limit,
            )
            demandFacts.underfilledInitialAnswer ||=
              (h.width ?? 1) > 1 &&
              request.cursor === undefined &&
              request.orderBy?.length === 1 &&
              request.limit === h.width &&
              answer.length === 1
            if (!installed && answer.length) {
              operations.begin()
              operations.write({ type: 'insert', value: row })
              installed = true
              const receipt = operations.commit()
              if (receipt !== true) await receipt
            }
            // The fixture has computed and applied this exact empty
            // answer. This is diagnostic receiving evidence; another
            // correct implementation may reach its fixed point earlier.
            if ((h.width ?? 1) > 1 && request.cursor && answer.length === 0) {
              demandFacts.emptyCursorAnswer = true
              observe('complete empty cursor answer supplied', {
                key,
                limit: request.limit,
                offset: request.offset,
                rows: 0,
              })
            }
          },
          unloadSubset() {},
        }
      },
    },
  })
  const live = createLiveQueryCollection((q) =>
    q
      .from({ row: source })
      .orderBy(({ row: value }) => value.data.rank, h.direction)
      .limit(h.width ?? 1)
      .select(({ row: value }) => ({
        id: value.id,
        rank: value.data.rank,
      })),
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
      orderedSeen: demandFacts.orderedSeen,
      boundarySeen: demandFacts.boundarySeen,
      freshIdentity: first !== second,
      ...((h.width ?? 1) > 1
        ? {
            requestedWidth: h.width,
            underfilledInitialAnswer: demandFacts.underfilledInitialAnswer,
            emptyCursorAnswer: demandFacts.emptyCursorAnswer,
          }
        : {}),
    })
    // Every generated construction must supply these same actual premises.
    // Labels alone cannot establish that the native getter/index path ran.
    if (
      equalValue &&
      formRetained &&
      demandFacts.orderedSeen &&
      demandFacts.boundarySeen &&
      ((h.width ?? 1) === 1 || demandFacts.underfilledInitialAnswer)
    )
      observe('reach', state(h))
    if ((h.width ?? 1) > 1 && demandFacts.emptyCursorAnswer)
      observe('reach', emptyCursorState(h))
    observe(
      'completed public rows',
      live.toArray.map(({ id, rank }) => ({ id, rank: rank.getTime() })),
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
        'Date history and cleanup failed',
        { cause: primary.error },
      )
    throw primary.error
  }
  if (errors.length)
    throw new AggregateError(errors, 'Date history cleanup failed')
}

function checkDateAccessor(
  h: History,
  observations: ReadonlyArray<Observation>,
  expected: ReturnType<typeof modelDateAccessor>,
): Verdict {
  const repeated = observations.find(
    (observation) =>
      observation.checkpoint === 'actual adapter demand' &&
      (observation.value as { repeated: boolean }).repeated,
  )
  if (repeated)
    return {
      kind: 'violation',
      law: 'distinct ordered source demand',
      checkpoint: repeated.checkpoint,
      difference: `A fixed source received the same exact semantic demand twice: ${JSON.stringify(repeated.value)}`,
    }
  const cut = observations.find(
    (observation) => observation.checkpoint === 'selected public cut',
  )?.value as { outcome?: string } | undefined
  const result = observations.find(
    (observation) => observation.checkpoint === 'completed public rows',
  )
  if (
    cut?.outcome !== 'fulfilled' ||
    !isDeepStrictEqual(result?.value, expected)
  )
    return {
      kind: 'violation',
      law: 'ordered Date window',
      checkpoint: 'completed public rows',
      difference: `Expected ${JSON.stringify(expected)}, observed ${JSON.stringify({ cut, result })}`,
    }
  // This check also runs on every generated output of every builder. The
  // route-specific calibrations remove its actual witness in turn.
  if (
    !observations.some(
      (observation) =>
        observation.checkpoint === 'reach' && observation.value === state(h),
    )
  )
    return {
      kind: 'violation',
      law: 'constructed reach',
      checkpoint: 'installed Date value',
      difference: `No native installed-value and exact-demand witness for ${state(h)}`,
    }
  return { kind: 'pass' }
}

function dateAccessorCalibrations(
  constructed: ReadonlyArray<(typeof constructions)[number]>,
): Array<Calibration<History, History>> {
  return [
    {
      name: 'rejects a repeated exact Date demand',
      history: { constructed: constructed[0]!.name },
      law: 'distinct ordered source demand',
      corrupt: (trace) => [
        ...trace,
        {
          checkpoint: 'actual adapter demand',
          value: { key: 'calibrated exact demand', repeated: true },
        },
      ],
    },
    ...constructed.map(({ name, enters }) => ({
      name: `rejects missing ${name}`,
      history: { constructed: name },
      law: 'constructed reach',
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(
          (observation) =>
            observation.checkpoint !== 'reach' ||
            !enters.includes(observation.value as string),
        ),
    })),
  ]
}

export function registerOrderedDateAccessorHistories(options: {
  owns: ReadonlyArray<string>
}): void {
  oracleProperty({
    id: 'ordered-work.date-accessor-distinct-demand',
    law: {
      statement:
        'A semantically constant nested Date value settles its initial ordered window without repeating an exact source demand.',
      authority:
        'ordered-work.work-underfilled-source distinct-request judgment; ARCHITECTURE.md Ordered requests and Atomic window publication; ordered-pagination-contract-2026-11-30.',
      limits:
        'One row, one indexed window, standard finite Date leaves, nested pure getter versus stored value, numeric key and both directions. Core Collection/compiler loading with a controlled complete provider. No native Query, mutation, arbitrary accessor side effect, transfer-volume or framework claim.',
    },
    owns: options.owns,
    histories: {
      arbitrary: history,
      runs: 8,
      fixedSeeds: [20261201],
      states: routes.map(state),
      constructed: constructions,
    },
    model: modelDateAccessor,
    driver: driveDateAccessor,
    check: checkDateAccessor,
    calibrations: dateAccessorCalibrations(constructions),
    timeout: 30_000,
  })
  oracleProperty({
    id: 'ordered-work.date-accessor-exhaustion',
    law: {
      statement:
        'A semantically constant nested Date value settles its initial ordered window without repeating an exact source demand.',
      authority:
        'ordered-work.work-underfilled-source distinct-request judgment; ARCHITECTURE.md Ordered requests and Atomic window publication; ordered-pagination-contract-2026-11-30.',
      limits:
        'One-row indexed source, requested widths two/three, standard finite Date leaves, nested pure getter versus stored value, numeric key and both directions. Same complete provider and public judgments as the width-one property. Empty cursor answers are measured, not a required request shape. No native Query, mutation, accessor side effect, transfer-volume or framework claim.',
    },
    owns: options.owns,
    histories: {
      arbitrary: exhaustionHistory,
      runs: 8,
      fixedSeeds: [20261201],
      fixed: [
        {
          name: 'fresh nested Date underfilled at timestamp zero',
          history: {
            milliseconds: 0,
            id: 0,
            direction: 'asc',
            fresh: true,
            width: 2,
          },
        },
      ],
      states: exhaustionRoutes.map(state),
      constructed: exhaustionConstructions,
      measured: exhaustionRoutes.map(emptyCursorState),
    },
    model: modelDateAccessor,
    driver: driveDateAccessor,
    check: checkDateAccessor,
    calibrations: dateAccessorCalibrations(exhaustionConstructions),
    timeout: 30_000,
  })
}

// Native receiving paths share the exact Date model, provider interpretation and
// refinement check. Only source construction and adapter observation differ.
export {
  modelDateAccessor,
  checkDateAccessor,
  evaluate as evaluateDateRequest,
  requestKey as dateRequestKey,
  hasDateConstant,
  state as dateAccessorState,
}
export type { History as DateAccessorHistory, Row as DateAccessorRow }
