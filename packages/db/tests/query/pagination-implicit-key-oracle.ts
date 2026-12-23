/**
 * This oracle owns the implicit-key tie promise of an ordered live query,
 * checked on its public rows during and after `preload()` and a window move.
 * It owns the code its caller lists; the core caller lists
 * `src/query/live/ordered-source-loader.ts`, `src/query/compiler/order-by.ts`,
 * `src/collection/subscription.ts`, `src/collection/ordered-snapshots.ts` and
 * `src/utils/cursor.ts`.
 *
 * ```ts
 * await live.preload()                          // → the window of rank ties broken by ascending key, also when rank is descending
 * await live.utils.setWindow({ offset, limit }) // → the next window by the same order, after every needed tie is acquired
 *                                               // → only the old or the completed window is public meanwhile
 * ```
 *
 * A provider may return tied rows in any order when the request names only
 * their rank. The live query still breaks those ties by its stable key, in
 * ascending order even when rank is descending. Core must acquire every tie
 * needed for that window before preload or a window move fulfills.
 *
 * Authority: the primary pagination owner's provider-tie-expansion law and
 * live ARCHITECTURE.md, Nested materialization and Atomic window publication.
 * The supported-domain decision ordered-pagination-contract-2026-11-30 limits
 * each ordered column to one non-nullish type. Historical mixed-type histories
 * and their exact state labels remain archived under contract-rescope-2026-11-30.
 *
 * The controlled provider chooses descending keys only after comparing every
 * ACTUAL requested term. Histories cross homogeneous numeric/string sources,
 * primary direction, indexing, cursor/offset transport, direct initial loads,
 * initial LEFT-joined filters, and unjoined window moves. Public changes during
 * each operation, held acquisition samples, and completed windows share one
 * ordinal model. Core and native Query static/function receivers share it.
 *
 * Limits: finite homogeneous numeric or lexical string ranks, numeric keys,
 * widths1–3, and one
 * held acquisition per operation. Joined keys are positive four-digit values
 * in one-to-one matched pairs, so pair-key order preserves numeric source-key
 * order. No arbitrary joined-key, mutation, framework, backend conformance,
 * implicit remote key order, or transfer-cost claim is made.
 */
import { isDeepStrictEqual } from 'node:util'
import fc from 'fast-check'
import { createCollection } from '../../src/collection/index.js'
import { createDeferred } from '../../src/deferred.js'
import { BasicIndex } from '../../src/indexes/basic-index.js'
import { eq, isUndefined, not } from '../../src/query/builder/functions.js'
import { createLiveQueryCollection } from '../../src/query/live-query-collection.js'
import { oracleProperty } from '../oracle-config.js'
import { referenceWindowRows } from './pagination-model-oracle.js'
import type { BasicExpression, OrderBy } from '../../src/query/ir.js'
import type { LoadSubsetOptions, SyncConfig } from '../../src/types.js'
import type { Calibration, Observation, Verdict } from '@tanstack/oracles'

export type ImplicitKeyRow = { id: number; rank: number | string }
const dimensions = {
  domain: fc.constant(`same-kind` as const),
  textFirst: fc.boolean(),
  direction: fc.constantFrom(`asc` as const, `desc` as const),
  autoIndex: fc.constantFrom(`eager` as const, `off` as const),
  transport: fc.constantFrom(`cursor` as const, `offset` as const),
  cut: fc.constantFrom(
    `initial` as const,
    `initial joined` as const,
    `window move` as const,
  ),
  width: fc.integer({ min: 1, max: 3 }),
  lowerExtra: fc.integer({ min: 0, max: 2 }),
  upperExtra: fc.integer({ min: 0, max: 2 }),
  firstKey: fc.integer({ min: -40, max: 40 }),
  keyStep: fc.integer({ min: 1, max: 7 }),
  digit: fc.integer({ min: 2, max: 7 }),
}
export const implicitKeyHistory = fc.oneof(
  { withCrossShrink: false },
  fc.record({
    ...dimensions,
    receiver: fc.constant(`core` as const),
    functionKey: fc.constant(false),
  }),
  fc.record({
    ...dimensions,
    receiver: fc.constant(`query` as const),
    functionKey: fc.boolean(),
  }),
)
export type ImplicitKeyHistory =
  typeof implicitKeyHistory extends fc.Arbitrary<infer H> ? H : never

// Every first finite response may contain only higher keys from one rank tie.
// A joined history rejects the highest one, leaving enough higher keys to fill
// a wrong window. Window moves establish an earlier prefix of the same value
// type. textFirst is the legacy replay field selecting an all-string source;
// it no longer places unlike types within a tie.
export function implicitKeyRows(h: ImplicitKeyHistory): Array<ImplicitKeyRow> {
  const low = h.width + h.lowerExtra
  const high = h.width + h.upperExtra + (h.cut === `initial joined` ? 1 : 0)
  const base = h.firstKey + (h.cut === `initial joined` ? 2000 : 0)
  const firstKind = (text: boolean) => (text ? String(h.digit) : h.digit)
  const ties = Array.from({ length: low + high }, (_, index) => ({
    id: base + index * h.keyStep,
    rank: firstKind(h.textFirst),
  }))
  const prefix =
    h.cut === `window move`
      ? Array.from({ length: h.width }, (_, index) => ({
          id: base + (low + high + index) * h.keyStep,
          // Lexical sentinels stay before digit strings in either direction,
          // including DESC widths that cross the numeric9→10 boundary.
          rank: h.textFirst
            ? h.direction === `asc`
              ? `!${index}`
              : `~${h.width - index}`
            : h.digit + (h.direction === `asc` ? -1 : 1) * (h.width - index),
        }))
      : []
  return [...prefix, ...ties]
}
export function implicitKeyMarkedIds(h: ImplicitKeyHistory): Array<number> {
  const rows = implicitKeyRows(h)
  return (h.cut === `initial joined` ? rows.slice(0, -1) : rows).map(
    ({ id }) => id,
  )
}

// The model combines rank plus the implicit key into authored ordinal positions.
// It never computes expected rows from a cursor, index, provider response, or
// production comparator. The joined abstraction is deliberately bounded:
// one-to-one matched pairs with equal-width positive source/marker keys have
// the same pair-key order as these numeric source positions. Unjoined histories
// also exercise signed keys. Primary DESC never reverses the final key order.
export function implicitKeyModel(h: ImplicitKeyHistory) {
  const rows = implicitKeyRows(h)
  const marked = new Set(implicitKeyMarkedIds(h))
  const projected = rows
    .map(({ id }, rank) => ({ id, rank }))
    .filter(({ id }) => h.cut !== `initial joined` || marked.has(id))
  const original = new Map(rows.map((row) => [row.id, row]))
  const window = (offset: number) =>
    referenceWindowRows(projected, `asc`, { offset, limit: h.width }).map(
      ({ id }) => original.get(id)!,
    )
  const offset = h.cut === `window move` ? h.width : 0
  const final = window(offset)
  const end = rows.findIndex(({ id }) => id === final.at(-1)?.id)
  return { initial: window(0), final, prefix: rows.slice(0, end + 1), offset }
}

// The provider interprets immutable request IR independently of the ordinal
// model. Unknown expressions reject the fixture. Its supported primitive
// domain uses strict equality and native scalar relations with SQL null logic.
function evaluate(expression: BasicExpression, row: ImplicitKeyRow): unknown {
  if (expression.type === `val`) return expression.value
  if (expression.type === `ref`) {
    const key = expression.path[0]
    if (expression.path.length !== 1 || (key !== `rank` && key !== `id`))
      throw new Error(`Unsupported implicit-key provider reference`)
    return row[key]
  }
  const args = expression.args.map((arg) => evaluate(arg, row))
  const [left, right] = args
  switch (expression.name) {
    case `eq`:
      return left == null || right == null ? null : left === right
    case `isNull`:
      return left === null
    case `isUndefined`:
      return left === undefined
    case `not`:
      return left == null ? null : !left
    case `and`:
      return args.includes(false)
        ? false
        : args.some((a) => a == null)
          ? null
          : true
    case `or`:
      return args.includes(true)
        ? true
        : args.some((a) => a == null)
          ? null
          : false
    case `gt`:
    case `gte`:
    case `lt`:
    case `lte`: {
      if (left == null || right == null) return null
      if (
        (typeof left !== `number` && typeof left !== `string`) ||
        (typeof right !== `number` && typeof right !== `string`)
      )
        throw new Error(`Unsupported implicit-key comparison operands`)
      return expression.name === `gt`
        ? left > right
        : expression.name === `gte`
          ? left >= right
          : expression.name === `lt`
            ? left < right
            : left <= right
    }
    default:
      throw new Error(`Unsupported implicit-key provider expression`)
  }
}
function requestedOrder(a: ImplicitKeyRow, b: ImplicitKeyRow, order: OrderBy) {
  for (const { expression, compareOptions: options } of order) {
    const left = evaluate(expression, a)
    const right = evaluate(expression, b)
    if (
      (typeof left !== `number` && typeof left !== `string`) ||
      (typeof right !== `number` && typeof right !== `string`) ||
      options.stringSort === `custom`
    )
      throw new Error(`Unsupported implicit-key provider order`)
    const result =
      typeof left === `string` &&
      typeof right === `string` &&
      options.stringSort === `locale`
        ? new Intl.Collator(options.locale, options.localeOptions).compare(
            left,
            right,
          )
        : left < right
          ? -1
          : left > right
            ? 1
            : 0
    if (result) return result * (options.direction === `asc` ? 1 : -1)
  }
  // These rows tie in every requested term. The provider need not know core's
  // implicit key: this legal opposite choice makes missing tie expansion visible.
  return b.id - a.id
}

type Snapshot = {
  rows: Array<ImplicitKeyRow>
  source: Array<ImplicitKeyRow>
  status: string
  window: { offset: number; limit: number } | null
}
export type ImplicitKeySourceFactory = (context: {
  id: string
  history: ImplicitKeyHistory
  answer: (options: LoadSubsetOptions) => Promise<Array<ImplicitKeyRow>>
}) => {
  functionKeyUsed: () => boolean
  subscribe: (listener: () => void) => () => void
  preload: () => Promise<unknown>
  move: () => true | Promise<unknown>
  snapshot: () => Snapshot
  cleanups: Array<() => unknown>
}
export const createImplicitKeyCoreSource: ImplicitKeySourceFactory = ({
  id,
  history,
  answer,
}) => {
  const installed = new Set<number>()
  let sync!: Parameters<SyncConfig<ImplicitKeyRow, number>[`sync`]>[0]
  const source = createCollection<ImplicitKeyRow, number>({
    id,
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    autoIndex: history.autoIndex,
    defaultIndexType: BasicIndex,
    defaultStringCollation: { stringSort: `lexical` },
    sync: {
      sync(operations) {
        sync = operations
        sync.markReady()
        return {
          async loadSubset(options) {
            const rows = await answer(options)
            sync.begin()
            for (const row of rows)
              if (!installed.has(row.id)) {
                sync.write({ type: `insert`, value: { ...row } })
                installed.add(row.id)
              }
            const receipt = sync.commit()
            if (receipt !== true) await receipt
          },
          unloadSubset() {},
        }
      },
    },
  })
  const markers = createCollection<{ id: number }, number>({
    id: `${id}-markers`,
    getKey: (row) => row.id,
    sync: {
      sync(operations) {
        operations.begin()
        for (const key of implicitKeyMarkedIds(history))
          operations.write({ type: `insert`, value: { id: key } })
        operations.commit()
        operations.markReady()
      },
    },
  })
  const live = createLiveQueryCollection((query) => {
    const from =
      history.cut === `initial joined`
        ? query
            .from({ row: source })
            .leftJoin({ marker: markers }, ({ row, marker }) =>
              eq(row.id, marker.id),
            )
            .where(({ marker }) => not(isUndefined(marker.id)))
        : query.from({ row: source })
    return from
      .orderBy(({ row }) => row.rank, history.direction)
      .limit(history.width)
      .select(({ row }) => ({ id: row.id, rank: row.rank }))
  })
  return {
    functionKeyUsed: () => false,
    subscribe: (listener) => {
      const subscription = live.subscribeChanges(listener, {
        includeInitialState: false,
      })
      return () => subscription.unsubscribe()
    },
    preload: () => live.preload(),
    move: () =>
      live.utils.setWindow({ offset: history.width, limit: history.width }),
    snapshot: () => ({
      rows: live.toArray.map(({ id: key, rank }) => ({ id: key, rank })),
      source: source.toArray.map(({ id: key, rank }) => ({ id: key, rank })),
      status: live.status,
      window: live.utils.getWindow() ?? null,
    }),
    cleanups: [
      () => live.cleanup(),
      () => source.cleanup(),
      () => markers.cleanup(),
    ],
  }
}

export const implicitKeyRoutes = (
  [
    { receiver: `core`, functionKey: false },
    { receiver: `query`, functionKey: false },
    { receiver: `query`, functionKey: true },
  ] as const
).flatMap((route) =>
  ([`same-kind`] as const).flatMap((domain) =>
    [false, true].flatMap((textFirst) =>
      ([`asc`, `desc`] as const).flatMap((direction) =>
        ([`initial`, `initial joined`, `window move`] as const).flatMap((cut) =>
          ([`cursor`, `offset`] as const).flatMap((transport) =>
            ([`eager`, `off`] as const).map((autoIndex) => ({
              ...route,
              domain,
              textFirst,
              direction,
              cut,
              transport,
              autoIndex,
            })),
          ),
        ),
      ),
    ),
  ),
)
export const implicitKeyState = (
  h: Pick<
    ImplicitKeyHistory,
    | `receiver`
    | `functionKey`
    | `domain`
    | `textFirst`
    | `direction`
    | `cut`
    | `transport`
    | `autoIndex`
  >,
) =>
  `${h.receiver}${h.functionKey ? ` function key` : ``} ${h.cut} establishes ${h.domain} implicit-key ties with ${h.textFirst ? `text` : `number`} provider first, ${h.direction} rank, ${h.transport} transport, ${h.autoIndex} indexing`
const completeCut = `implicit-key history completed`
let sequence = 0

// A real acquisition is held before any of its rows are delivered. The first
// subscriber is installed before that release, so every public callback during
// initial loading and movement is retained. Ordinary source updates are absent.
export async function driveImplicitKey(
  h: ImplicitKeyHistory,
  observe: (checkpoint: string, value: unknown) => void,
  factory: ImplicitKeySourceFactory,
): Promise<void> {
  const backend = implicitKeyRows(h)
  const answers: Array<{
    phase: string
    rows: Array<ImplicitKeyRow>
    order: Array<{ path: Array<string>; direction: string }>
    cursor: boolean
    offset: number
    limit: number | null
  }> = []
  let phase = `initial`
  const holds: Array<{
    phase: string
    release: ReturnType<typeof createDeferred<void>>
    entered: ReturnType<typeof createDeferred<void>>
    used: boolean
    released: boolean
  }> = []
  const makeHold = () => {
    const hold = {
      phase,
      release: createDeferred<void>(),
      entered: createDeferred<void>(),
      used: false,
      released: false,
    }
    holds.push(hold)
    return hold
  }
  let hold = makeHold()
  const answer = async (options: LoadSubsetOptions) => {
    const cursor = h.transport === `cursor` && options.cursor !== undefined
    let rows = backend.filter(
      (row) =>
        (!options.where || evaluate(options.where, row) === true) &&
        (!cursor || evaluate(options.cursor!.whereFrom, row) === true),
    )
    if (options.orderBy?.length) {
      rows.sort((a, b) => requestedOrder(a, b, options.orderBy!))
    }
    // A finite request stays finite even if its authored ordering is missing.
    const offset = cursor ? 0 : (options.offset ?? 0)
    rows = rows.slice(
      offset,
      options.limit === undefined ? undefined : offset + options.limit,
    )
    answers.push({
      phase,
      rows: rows.map((row) => ({ ...row })),
      order: (options.orderBy ?? []).map(({ expression, compareOptions }) => {
        if (expression.type !== `ref`)
          throw new Error(`Unsupported implicit-key order expression`)
        return {
          path: [...expression.path],
          direction: compareOptions.direction,
        }
      }),
      cursor: options.cursor !== undefined,
      offset: options.offset ?? 0,
      limit: options.limit ?? null,
    })
    if (!hold.used) {
      const current = hold
      current.used = true
      observe(`held acquisition`, {
        phase: current.phase,
        delivered: 0,
        answerRows: rows.length,
      })
      current.entered.resolve(undefined)
      await current.release.promise
    }
    return rows.map((row) => ({ ...row }))
  }
  const resources = factory({
    id: `implicit-key-${sequence++}`,
    history: h,
    answer,
  })
  type OperationOutcome = `pending` | `fulfilled` | `rejected`
  const record = (checkpoint: string, operationOutcome?: OperationOutcome) =>
    observe(checkpoint, {
      phase,
      acquisitionHeld: !hold.released,
      acquisitionStarted: hold.used,
      ...(operationOutcome === undefined ? {} : { operationOutcome }),
      ...resources.snapshot(),
    })
  // A public operation can reject before the controlled acquisition starts.
  // Record that outcome at the same cut as a rejection after delivery; setup
  // errors outside the operation retain their original driver-error path.
  const performOperation = async (
    start: () => true | Promise<unknown>,
    checkpoint: `initial outcome` | `move outcome`,
  ) => {
    const rejected = (error: unknown): never => {
      observe(checkpoint, `rejected`)
      throw error
    }
    let pending: true | Promise<unknown>
    try {
      pending = start()
    } catch (error) {
      return rejected(error)
    }
    let outcome: OperationOutcome = pending === true ? `fulfilled` : `pending`
    // Observe the actual operation before racing provider entry. A promise that
    // claims success while required acquisition is held must remain visible in
    // this sample even when releasing the provider later repairs every row.
    const tracked = Promise.resolve(pending).then(
      (value) => {
        outcome = `fulfilled`
        return value
      },
      (error) => {
        outcome = `rejected`
        throw error
      },
    )
    await Promise.race([hold.entered.promise, tracked]).catch(rejected)
    // Recorder failures are original driver errors, not operation rejections.
    record(`held window`, outcome)
    hold.released = true
    hold.release.resolve(undefined)
    await tracked.catch(rejected)
    observe(checkpoint, `fulfilled`)
  }
  let unsubscribe: (() => void) | undefined
  let primary: { error: unknown } | undefined
  try {
    unsubscribe = resources.subscribe(() => record(`public change`))
    await performOperation(() => resources.preload(), `initial outcome`)
    record(`initial window`)
    if (h.cut === `window move`) {
      phase = `move`
      hold = makeHold()
      await performOperation(() => resources.move(), `move outcome`)
      record(`moved window`)
    }
    observe(`provider answers`, answers)
    const window = resources.snapshot().window
    if (
      answers.length > 0 &&
      holds.every((item) => item.used) &&
      resources.functionKeyUsed() === h.functionKey &&
      window?.offset === (h.cut === `window move` ? h.width : 0) &&
      window.limit === h.width
    )
      observe(`reach`, implicitKeyState(h))
    observe(completeCut, true)
  } catch (error) {
    primary = { error }
  }
  const failures: Array<unknown> = []
  for (const item of holds) item.release.resolve(undefined)
  for (const cleanup of [() => unsubscribe?.(), ...resources.cleanups]) {
    try {
      await cleanup()
    } catch (error) {
      failures.push(error)
    }
  }
  if (primary) {
    if (failures.length)
      throw new AggregateError(
        [primary.error, ...failures],
        `Implicit-key history and cleanup failed`,
        { cause: primary.error },
      )
    throw primary.error
  }
  if (failures.length)
    throw new AggregateError(failures, `Implicit-key cleanup failed`)
}

export function checkImplicitKey(
  h: ImplicitKeyHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof implicitKeyModel>,
): Verdict {
  const bad = (
    law: string,
    checkpoint: string,
    difference: string,
  ): Verdict => ({ kind: `violation`, law, checkpoint, difference })
  for (const observation of trace) {
    if (
      observation.checkpoint.endsWith(` outcome`) &&
      observation.value !== `fulfilled`
    )
      return bad(
        `ordered operation outcome`,
        observation.checkpoint,
        `A conforming exact-demand provider must allow the operation to fulfill.`,
      )
    if (
      [
        `public change`,
        `held window`,
        `initial window`,
        `moved window`,
      ].includes(observation.checkpoint)
    ) {
      const value = observation.value as Snapshot & {
        phase: string
        acquisitionHeld: boolean
        acquisitionStarted: boolean
        operationOutcome?: `pending` | `fulfilled` | `rejected`
      }
      if (
        observation.checkpoint === `held window` &&
        value.operationOutcome === `rejected`
      )
        return bad(
          `ordered operation outcome`,
          observation.checkpoint,
          `A conforming exact-demand provider must allow the operation to fulfill.`,
        )
      if (
        observation.checkpoint === `held window` &&
        value.operationOutcome !== `pending`
      )
        return bad(
          `ordered operation waits for acquisition`,
          observation.checkpoint,
          `The operation ${value.operationOutcome} before its required acquisition was released.`,
        )
      const old = value.phase === `move` ? expected.initial : []
      const next = value.phase === `move` ? expected.final : expected.initial
      const isFinal =
        observation.checkpoint === `initial window` ||
        observation.checkpoint === `moved window`
      const allowed = isFinal
        ? [next]
        : observation.checkpoint === `held window` || value.acquisitionHeld
          ? [old]
          : [old, next]
      if (!allowed.some((rows) => isDeepStrictEqual(value.rows, rows)))
        return bad(
          isFinal
            ? `ordered implicit-key window`
            : `atomic implicit-key window publication`,
          observation.checkpoint,
          `Expected ${JSON.stringify(allowed)}; observed ${JSON.stringify(value.rows)}.`,
        )
      if (
        isFinal &&
        (value.status !== `ready` ||
          value.window?.offset !==
            (value.phase === `move` ? expected.offset : 0) ||
          value.window.limit !== h.width)
      )
        return bad(
          `ordered implicit-key window`,
          observation.checkpoint,
          `The completed window must be ready with its requested offset and limit.`,
        )
      if (
        observation.checkpoint ===
        (h.cut === `window move` ? `moved window` : `initial window`)
      ) {
        const missing = expected.prefix.filter(
          (row) =>
            !value.source.some((stored) => isDeepStrictEqual(stored, row)),
        )
        if (missing.length)
          return bad(
            `source prefix`,
            observation.checkpoint,
            `Missing implicit-key source-prefix rows ${JSON.stringify(missing)}.`,
          )
      }
    }
  }
  // Prefixes produced by a driver error preserve that original error in the
  // framework. Every normally completed history requires its cuts and state.
  if (!trace.some((o) => o.checkpoint === completeCut && o.value === true))
    return { kind: `pass` }
  const requiredCuts = [
    `initial outcome`,
    `initial window`,
    `held window`,
    `provider answers`,
    ...(h.cut === `window move` ? [`move outcome`, `moved window`] : []),
  ]
  if (requiredCuts.some((cut) => !trace.some((o) => o.checkpoint === cut)))
    return bad(
      `observation completeness`,
      completeCut,
      `A completed implicit-key history omitted a required public cut.`,
    )
  const needed = h.cut === `window move` ? [`initial`, `move`] : [`initial`]
  if (
    needed.some(
      (name) =>
        !trace.some(
          (o) =>
            o.checkpoint === `held window` &&
            (o.value as { phase: string }).phase === name,
        ),
    )
  )
    return bad(
      `observation completeness`,
      completeCut,
      `A completed operation omitted its held public-window sample.`,
    )
  if (
    needed.some(
      (name) =>
        !trace.some(
          (o) =>
            o.checkpoint === `held acquisition` &&
            (o.value as { phase: string; delivered: number }).phase === name &&
            (o.value as { delivered: number }).delivered === 0,
        ),
    )
  )
    return bad(
      `constructed reach`,
      completeCut,
      `A required actual acquisition was not held before row delivery.`,
    )
  if (
    !trace.some(
      (o) => o.checkpoint === `reach` && o.value === implicitKeyState(h),
    )
  )
    return bad(
      `constructed reach`,
      completeCut,
      `The generated receiving state was not entered: ${implicitKeyState(h)}.`,
    )
  return { kind: `pass` }
}

export function registerImplicitKeyHistories(options: {
  id: string
  receiver: ImplicitKeyHistory[`receiver`]
  factory: ImplicitKeySourceFactory
  owns: ReadonlyArray<string>
}): void {
  const routes = implicitKeyRoutes.filter(
    (route) => route.receiver === options.receiver,
  )
  const arbitrary = implicitKeyHistory.map(
    (h): ImplicitKeyHistory =>
      options.receiver === `core`
        ? { ...h, receiver: `core`, functionKey: false }
        : { ...h, receiver: `query` },
    (h) => {
      if (
        !implicitKeyHistory.canShrinkWithoutContext(h) ||
        h.receiver !== options.receiver
      )
        throw new Error(`Expected an implicit-key receiving history`)
      return h
    },
  )
  // These controls deliberately replace a public operation's result. Their
  // provider still answers complete demands: they do not require a legitimate
  // source failure to fulfill. One microtask before provider entry lets an
  // initial rejection precede the controlled acquisition's held signal.
  const rejectOperation =
    (operation: `preload` | `move`): ImplicitKeySourceFactory =>
    (context) => ({
      ...options.factory({
        ...context,
        answer: (request) =>
          Promise.resolve().then(() => context.answer(request)),
      }),
      [operation]: () =>
        Promise.reject(new Error(`Deliberate wrong ${operation} rejection`)),
    })
  // A wrong public operation may claim success while its real underlying work
  // waits for the held provider. Retain that work so calibration cleanup joins
  // it after the driver releases the acquisition.
  const fulfillEarly =
    (operation: `preload` | `move`): ImplicitKeySourceFactory =>
    (context) => {
      const resources = options.factory(context)
      const pending: Array<Promise<unknown>> = []
      return {
        ...resources,
        [operation]: () => {
          const actual = Promise.resolve(resources[operation]())
          void actual.catch(() => {})
          pending.push(actual)
          return true
        },
        cleanups: [() => Promise.all(pending), ...resources.cleanups],
      }
    }
  const calibrations: Array<
    Calibration<ImplicitKeyHistory, ImplicitKeyHistory>
  > = (options.receiver === `core` ? [false] : [false, true]).flatMap(
    (functionKey) => {
      const name = implicitKeyState({
        receiver: options.receiver,
        functionKey,
        domain: `same-kind`,
        textFirst: false,
        direction: `asc`,
        cut: `initial`,
        transport: `offset`,
        autoIndex: `eager`,
      })
      return [
        ...([`preload`, `move`] as const).map((operation) => ({
          name: `${functionKey ? `function` : `static`} rejects ${operation} fulfillment while acquisition is held`,
          history: {
            constructed: implicitKeyState({
              receiver: options.receiver,
              functionKey,
              domain: `same-kind`,
              textFirst: false,
              direction: `asc`,
              cut: operation === `preload` ? `initial` : `window move`,
              transport: `offset`,
              autoIndex: `eager`,
            }),
          },
          law: `ordered operation waits for acquisition`,
          driver: (
            h: ImplicitKeyHistory,
            observe: (checkpoint: string, value: unknown) => void,
          ) => driveImplicitKey(h, observe, fulfillEarly(operation)),
        })),
        ...([`preload`, `move`] as const).map((operation) => ({
          name: `${functionKey ? `function` : `static`} judges ${operation} rejection before acquisition is held`,
          history: {
            constructed: implicitKeyState({
              receiver: options.receiver,
              functionKey,
              domain: `same-kind`,
              textFirst: false,
              direction: `asc`,
              cut: operation === `preload` ? `initial` : `window move`,
              transport: `offset`,
              autoIndex: `eager`,
            }),
          },
          law: `ordered operation outcome`,
          driver: (
            h: ImplicitKeyHistory,
            observe: (checkpoint: string, value: unknown) => void,
          ) => driveImplicitKey(h, observe, rejectOperation(operation)),
        })),
        {
          name: `${functionKey ? `function` : `static`} rejects a wrong implicit-key window`,
          history: { constructed: name },
          law: `ordered implicit-key window`,
          corrupt: (trace) =>
            trace.map((o) =>
              o.checkpoint === `initial window`
                ? { ...o, value: { ...(o.value as object), rows: [] } }
                : o,
            ),
        },
        {
          name: `${functionKey ? `function` : `static`} rejects a transient completed window while acquisition is held`,
          history: { constructed: name },
          law: `atomic implicit-key window publication`,
          corrupt: (trace) => {
            const complete = trace.find(
              (o) => o.checkpoint === `initial window`,
            )?.value as Snapshot
            return trace.flatMap((o) =>
              o.checkpoint === `held window`
                ? [
                    {
                      checkpoint: `public change`,
                      value: {
                        ...(o.value as object),
                        rows: complete.rows,
                      },
                    },
                    o,
                  ]
                : [o],
            )
          },
        },
        {
          name: `${functionKey ? `function` : `static`} rejects missing generated receiving reach`,
          history: { constructed: name },
          law: `constructed reach`,
          corrupt: (trace) => trace.filter((o) => o.checkpoint !== `reach`),
        },
        {
          name: `${functionKey ? `function` : `static`} rejects a missing completed cut`,
          history: { constructed: name },
          law: `observation completeness`,
          corrupt: (trace) =>
            trace.filter((o) => o.checkpoint !== `initial window`),
        },
      ]
    },
  )
  oracleProperty({
    id: options.id,
    law: {
      statement: `Initial loads and window moves acquire ordering ties before applying the implicit ascending stable key, and publish only coherent old or completed windows.`,
      authority: `pagination.provider-tie-expansion; live ARCHITECTURE.md, Nested materialization and Atomic window publication; ordered-pagination-contract-2026-11-30.`,
      limits: `Finite homogeneous numeric or lexical string ties; implicit numeric keys; widths1–3; direct initial, initial one-to-one LEFT-joined filter, or one unjoined window move; eager/off indexes; complete cursor/offset controlled providers. Joined histories use positive four-digit keys whose pair order preserves the modeled source order. No arbitrary joined keys, external provider, mutation, framework or transfer-cost claim.`,
    },
    owns: options.owns,
    histories: {
      arbitrary,
      runs: 25,
      fixedSeeds: [20261125],
      states: routes.map(implicitKeyState),
      constructed: routes.map((route) => ({
        name: implicitKeyState(route),
        enters: [implicitKeyState(route)],
        build: (base: ImplicitKeyHistory): ImplicitKeyHistory => ({
          ...base,
          ...route,
        }),
      })),
    },
    model: implicitKeyModel,
    driver: (h, observe) => driveImplicitKey(h, observe, options.factory),
    check: checkImplicitKey,
    calibrations,
    timeout: 120_000,
  })
}
