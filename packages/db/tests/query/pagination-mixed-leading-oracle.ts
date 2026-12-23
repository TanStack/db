/**
 * This shared oracle owns the ordered-window promise over complete leading-value
 * ties, checked on the live query's `toArray` after `preload()` and after one
 * `utils.setWindow(...)` move. Each receiver passes the owned code: the core
 * receiver in `pagination-oracle.property.test.ts` owns
 * `src/query/live/ordered-source-loader.ts`, `src/utils/cursor.ts`,
 * `src/collection/subscription.ts` and `src/collection/ordered-snapshots.ts`;
 * the Query receiver owns `queryCollectionOptions`, `src/query-sync.ts` and
 * `src/query-extensions.ts`.
 *
 * ```ts
 * createLiveQueryCollection((q) => q.from({ row }).orderBy(rank).orderBy(id).limit(width)).preload()
 *   // → the first `width` source rows in (rank, id) order, every required leading-tie row retained
 * live.utils.setWindow({ offset, limit: width })
 *   // → the `width` rows at `offset` in the recomputed order
 * q.from({ row }).leftJoin({ marker }, ...).where(marked).orderBy(rank).orderBy(id).limit(width)
 *   // → preload() fulfills only after later eligible rows are acquired, when the first complete leading tie is entirely rejected
 * ```
 *
 * An ordered live-query window equals the primary pagination owner's complete
 * source recomputation. Each ordered column has one non-nullish value type;
 * null and undefined may accompany it. Explicit unique-ID ordering resolves
 * ties. Complete leading-value tie answers must retain every row the window
 * needs before strict continuation advances.
 *
 * Authority: the existing orderBy/limit contract, ARCHITECTURE.md Ordered
 * requests, Initial demand and Atomic window publication, and the maintainer
 * decision ordered-pagination-contract-2026-11-30. The historical mixed-leading
 * filename and property IDs remain for replay continuity. Unsupported mixed
 * types, their original source and exact state labels are archived under
 * review-evidence/.../contract-rescope-2026-11-30; they carry no product claim.
 *
 * Core and native Query static/function receivers share this grammar, ordinal
 * model and check. Limits: finite numeric, lexical string, Date, nullish/numeric
 * and numeric-locale string families; one trailing unique numeric ID order;
 * eager/off indexing; widths one or two; initial LEFT-joined filtering or one
 * window move; exact cursor/offset-aware controlled providers. No provider
 * conformance, transfer bound, mutation or framework-host claim is made.
 */
import { isDeepStrictEqual } from 'node:util'
import fc from 'fast-check'
import { createCollection } from '../../src/collection/index.js'
import { BasicIndex } from '../../src/indexes/basic-index.js'
import { createLiveQueryCollection } from '../../src/query/live-query-collection.js'
import { eq, isUndefined, not } from '../../src/query/builder/functions.js'
import { oracleProperty } from '../oracle-config.js'
import { referenceWindowRows } from './pagination-model-oracle.js'
import type { LoadSubsetOptions, SyncConfig } from '../../src/types.js'
import type { BasicExpression, OrderBy } from '../../src/query/ir.js'
import type { Calibration, Observation, Verdict } from '@tanstack/oracles'

export type MixedLeadingRow = {
  id: number
  rank: number | string | Date | null | undefined
}
// Observation data preserves Date values by timestamp and distinguishes an
// undefined rank from null. Reference identity is outside this ordered-value law.
function observationRows(rows: ReadonlyArray<MixedLeadingRow>) {
  return rows.map(({ id, rank }) => ({
    id,
    rank:
      rank instanceof Date
        ? { dateMilliseconds: rank.getTime() }
        : rank === undefined
          ? { undefined: true }
          : rank,
  }))
}
const sharedGrammar = {
  digit: fc.integer({ min: 2, max: 6 }),
  autoIndex: fc.constantFrom(`eager` as const, `off` as const),
  width: fc.integer({ min: 1, max: 2 }),
  numericExtra: fc.integer({ min: 0, max: 2 }),
  textExtra: fc.integer({ min: 0, max: 2 }),
  firstId: fc.integer({ min: -20, max: 40 }),
  idStep: fc.integer({ min: 1, max: 5 }),
  direction: fc.constantFrom(`asc` as const, `desc` as const),
  tieDirection: fc.constantFrom(`asc` as const, `desc` as const),
  cut: fc.constantFrom(`initial joined` as const, `window move` as const),
  transport: fc.constantFrom(`cursor` as const, `offset` as const),
}

// The source begins empty. IDs place two groups within one leading tie. The
// initial join rejects the first group, or a window moves past it. Numeric,
// string and Date families exercise strict ties; null/undefined and numeric
// collation retain the existing supported comparison boundaries. numericExtra
// and textExtra retain their replay-field names and count the two tie groups.
// The three legacy placement flags are fixed false: their former mixed-type
// distinctions are outside the November 30 supported-domain decision.
// Index mode, transport, order directions, cardinalities and receiving route
// each preserve a distinct acquisition or ordering premise.
const supportedGrammar = {
  ...sharedGrammar,
  domain: fc.constantFrom(
    `number` as const,
    `string` as const,
    `date` as const,
    `nullish` as const,
    `locale` as const,
  ),
  interstitial: fc.constant(false),
  textFirst: fc.constant(false),
  alternating: fc.constant(false),
}
export const mixedLeadingHistory = fc.oneof(
  { withCrossShrink: false },
  fc.record({
    ...supportedGrammar,
    receiver: fc.constant(`core` as const),
    functionKey: fc.constant(false),
  }),
  fc.record({
    ...supportedGrammar,
    receiver: fc.constant(`query` as const),
    functionKey: fc.boolean(),
  }),
)
type GeneratedMixedLeadingHistory =
  typeof mixedLeadingHistory extends fc.Arbitrary<infer H> ? H : never
export type MixedLeadingHistory = GeneratedMixedLeadingHistory & {
  // Additive adjunct only. Existing arbitrary/replay streams omit this flag.
  // It specifies authored marker membership, not a production classification.
  rejectLeadingTie?: true
}

// Partition by receiving path without discarding generated inputs. Every
// value, schedule and placement remains available in each receiver's grammar;
// only core's unsupported function-key flag is fixed. The unmapper recognizes
// constructed histories while rejecting another receiver's inputs.
export function mixedLeadingHistoryFor(
  receiver: MixedLeadingHistory[`receiver`],
): fc.Arbitrary<MixedLeadingHistory> {
  return mixedLeadingHistory.map(
    (history): MixedLeadingHistory =>
      receiver === `core`
        ? { ...history, receiver, functionKey: false }
        : { ...history, receiver },
    (history) => {
      if (
        !mixedLeadingHistory.canShrinkWithoutContext(history) ||
        history.receiver !== receiver ||
        (receiver === `core` && history.functionKey)
      )
        throw new Error(`Expected a ${receiver} mixed-leading history`)
      return history
    },
  )
}

export function mixedLeadingRows(
  h: MixedLeadingHistory,
): Array<MixedLeadingRow> {
  const numeric = h.width + h.numericExtra
  const text = h.width + h.textExtra
  const sign = h.direction === `asc` ? 1 : -1
  const idStep = h.idStep * (h.tieDirection === `asc` ? 1 : -1)
  return Array.from({ length: numeric + text + h.width }, (_, index) => {
    const inFirst = index < numeric
    const inTie = index < numeric + text
    const following = sign * (index - numeric - text + 1)
    const rank =
      h.domain === `date`
        ? new Date((h.digit + (inTie ? 0 : following)) * 1000)
        : h.domain === `nullish`
          ? inFirst
            ? null
            : inTie
              ? undefined
              : following
          : h.domain === `locale`
            ? inFirst
              ? String(h.digit)
              : inTie
                ? `0${h.digit}`
                : String(h.digit + following)
            : h.domain === `string`
              ? String(h.digit + (inTie ? 0 : following))
              : h.digit + (inTie ? 0 : following)
    return { id: h.firstId + index * idStep, rank }
  })
}

// This native finite-domain check validates the controlled provider's total
// order premise. The expected window below does not call this comparator.
function compareRows(
  a: MixedLeadingRow,
  b: MixedLeadingRow,
  h: MixedLeadingHistory,
): number {
  const idOrder = (a.id - b.id) * (h.tieDirection === `asc` ? 1 : -1)
  // Null placement is explicitly first in every receiving query. Date values
  // use their scalar time; locale controls use numeric collation. The authored
  // ordinal model never calls this provider/premise comparator.
  if (a.rank == null || b.rank == null) {
    return (a.rank == null ? (b.rank == null ? 0 : -1) : 1) || idOrder
  }
  const nativeA = a.rank instanceof Date ? a.rank.getTime() : a.rank
  const nativeB = b.rank instanceof Date ? b.rank.getTime() : b.rank
  const leading =
    h.domain === `locale`
      ? new Intl.Collator(`en`, { numeric: true }).compare(
          String(a.rank),
          String(b.rank),
        )
      : nativeA < nativeB
        ? -1
        : nativeA > nativeB
          ? 1
          : 0
  return leading * (h.direction === `asc` ? 1 : -1) || idOrder
}
export function hasTotalMixedLeadingOrder(h: MixedLeadingHistory): boolean {
  const rows = mixedLeadingRows(h)
  const compare = (a: MixedLeadingRow, b: MixedLeadingRow) =>
    compareRows(a, b, h)
  return rows.every(
    (a, index) =>
      (index === 0 || compare(rows[index - 1]!, a) < 0) &&
      compare(a, a) === 0 &&
      rows.every(
        (b) =>
          Math.sign(compare(a, b)) === -Math.sign(compare(b, a)) &&
          rows.every(
            (c) =>
              !(compare(a, b) <= 0 && compare(b, c) <= 0) || compare(a, c) <= 0,
          ),
      ),
  )
}

// The authored full row order is mapped to numeric ordinal ranks solely for
// the existing pagination model. This abstraction combines the leading rank
// and trailing ID into one position; production still receives both terms and
// their authored values and comparison options. It does not invent a cross-kind
// order or a new Date, nullish, or locale policy.
export function mixedLeadingModel(h: MixedLeadingHistory) {
  const rows = mixedLeadingRows(h)
  const numeric = h.width + h.numericExtra
  const rejected = h.rejectLeadingTie
    ? numeric + h.width + h.textExtra
    : numeric
  const projected = rows.map((row, rank) => ({ id: row.id, rank }))
  const eligible =
    h.cut === `initial joined` ? projected.slice(rejected) : projected
  const original = new Map(rows.map((row) => [row.id, row]))
  const window = (offset: number) =>
    referenceWindowRows(eligible, `asc`, { offset, limit: h.width }).map(
      ({ id }) => original.get(id)!,
    )
  const final = window(h.cut === `window move` ? numeric : 0)
  const end = rows.findIndex((row) => row.id === final.at(-1)?.id)
  return {
    initial: observationRows(window(0)),
    final: observationRows(final),
    prefix: observationRows(rows.slice(0, end + 1)),
  }
}

// Equality is strict for this primitive domain; relational comparisons use
// native scalar order. These are the public IR semantics (eq and compareValues),
// not the production cursor builder or its classification. Unknown expressions
// reject the test provider instead of silently broadening its answer.
function evaluate(expression: BasicExpression, row: MixedLeadingRow): unknown {
  if (expression.type === `val`) return expression.value
  if (expression.type === `ref`) {
    if (
      expression.path.length !== 1 ||
      ![`rank`, `id`].includes(expression.path[0]!)
    )
      throw new Error(`Unsupported mixed-leading provider reference`)
    return row[expression.path[0] as keyof MixedLeadingRow]
  }
  const args = expression.args.map((arg) => evaluate(arg, row))
  const left = args[0]
  const right = args[1]
  switch (expression.name) {
    case `eq`:
      return left == null || right == null
        ? null
        : left instanceof Date && right instanceof Date
          ? left.getTime() === right.getTime()
          : left === right
    case `gt`:
    case `gte`:
    case `lt`:
    case `lte`: {
      if (left == null || right == null) return null
      if (
        (typeof left !== `number` &&
          typeof left !== `string` &&
          !(left instanceof Date)) ||
        (typeof right !== `number` &&
          typeof right !== `string` &&
          !(right instanceof Date))
      )
        throw new Error(`Unsupported mixed-leading comparison operands`)
      const scalarLeft = left instanceof Date ? left.getTime() : left
      const scalarRight = right instanceof Date ? right.getTime() : right
      const compared =
        scalarLeft < scalarRight ? -1 : scalarLeft > scalarRight ? 1 : 0
      return expression.name === `gt`
        ? compared > 0
        : expression.name === `gte`
          ? compared >= 0
          : expression.name === `lt`
            ? compared < 0
            : compared <= 0
    }
    case `isNull`:
      return left === null
    case `isUndefined`:
      return left === undefined
    case `not`:
      return left == null ? null : !left
    case `or`:
      return args.some((arg) => arg === true)
        ? true
        : args.some((arg) => arg == null)
          ? null
          : false
    case `and`:
      return args.some((arg) => arg === false)
        ? false
        : args.some((arg) => arg == null)
          ? null
          : true
    default:
      throw new Error(`Unsupported mixed-leading expression ${expression.name}`)
  }
}

// A controlled provider must honor the order core actually requests. Sorting
// by the authored history here would conceal an omitted or reversed order
// term. This evaluator is separate from the ordinal expected-window model and
// from the authored full-row-order premise check above.
function compareRequestedRows(
  a: MixedLeadingRow,
  b: MixedLeadingRow,
  order: OrderBy,
): number {
  for (const term of order) {
    const left = evaluate(term.expression, a)
    const right = evaluate(term.expression, b)
    const options = term.compareOptions
    if (left == null || right == null) {
      if (left == null && right == null) continue
      return (left == null ? -1 : 1) * (options.nulls === `first` ? 1 : -1)
    }
    if (
      (typeof left !== `number` &&
        typeof left !== `string` &&
        !(left instanceof Date)) ||
      (typeof right !== `number` &&
        typeof right !== `string` &&
        !(right instanceof Date))
    )
      throw new Error(`Unsupported mixed-leading provider order operands`)
    if (options.stringSort === `custom`)
      throw new Error(
        `Custom provider order is outside the mixed-leading grammar`,
      )
    const scalarLeft = left instanceof Date ? left.getTime() : left
    const scalarRight = right instanceof Date ? right.getTime() : right
    const compared =
      typeof left === `string` &&
      typeof right === `string` &&
      options.stringSort === `locale`
        ? new Intl.Collator(options.locale, options.localeOptions).compare(
            left,
            right,
          )
        : scalarLeft < scalarRight
          ? -1
          : scalarLeft > scalarRight
            ? 1
            : 0
    if (compared) return compared * (options.direction === `asc` ? 1 : -1)
  }
  return 0
}

// Factories retain every runtime value. The shared orchestration receives only
// public observations and operation callbacks. A built Query receiver therefore
// never passes a Collection or expression between two copies of @tanstack/db.
export type MixedLeadingSourceFactory = (context: {
  id: string
  history: MixedLeadingHistory
  answer: (options: LoadSubsetOptions) => Array<MixedLeadingRow>
}) => {
  functionKeyUsed: () => boolean
  preload: () => Promise<unknown>
  move: () => true | Promise<unknown>
  snapshot: () => Window
  cleanups: Array<() => unknown>
}

export function mixedLeadingCollation(h: MixedLeadingHistory) {
  return h.domain === `locale`
    ? {
        stringSort: `locale` as const,
        locale: `en`,
        localeOptions: { numeric: true },
      }
    : { stringSort: `lexical` as const }
}

export function mixedLeadingMarkedIds(h: MixedLeadingHistory): Array<number> {
  const rows = mixedLeadingRows(h)
  return (
    h.cut === `initial joined`
      ? rows.slice(
          h.width +
            h.numericExtra +
            (h.rejectLeadingTie ? h.width + h.textExtra : 0),
        )
      : rows
  ).map((row) => row.id)
}

export const createMixedLeadingCoreSource: MixedLeadingSourceFactory = ({
  id,
  history,
  answer,
}) => {
  let sync!: Parameters<SyncConfig<MixedLeadingRow, number>[`sync`]>[0]
  const installed = new Set<number>()
  const source = createCollection<MixedLeadingRow, number>({
    id,
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    defaultStringCollation: mixedLeadingCollation(history),
    autoIndex: history.autoIndex,
    defaultIndexType: BasicIndex,
    sync: {
      sync: (operations) => {
        sync = operations
        sync.markReady()
        return {
          loadSubset: async (options) => {
            const rows = answer(options)
            sync.begin()
            for (const row of rows) {
              if (installed.has(row.id)) continue
              sync.write({ type: `insert`, value: { ...row } })
              installed.add(row.id)
            }
            const applied = sync.commit()
            if (applied !== true) await applied
          },
          unloadSubset: () => {},
        }
      },
    },
  })
  const markers = createCollection<{ id: number }, number>({
    id: `${id}-markers`,
    getKey: (row) => row.id,
    sync: {
      sync: (operations) => {
        operations.begin()
        for (const rowId of mixedLeadingMarkedIds(history))
          operations.write({ type: `insert`, value: { id: rowId } })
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
      .orderBy(({ row }) => row.rank, {
        direction: history.direction,
        nulls: `first`,
      })
      .orderBy(({ row }) => row.id, history.tieDirection)
      .limit(history.width)
      .select(({ row }) => ({ id: row.id, rank: row.rank }))
  })
  return {
    functionKeyUsed: () => false,
    preload: () => live.preload(),
    move: () =>
      live.utils.setWindow({
        offset: history.width + history.numericExtra,
        limit: history.width,
      }),
    snapshot: () => ({
      rows: live.toArray.map(({ id: rowId, rank }) => ({ id: rowId, rank })),
      source: source.toArray.map(({ id: rowId, rank }) => ({
        id: rowId,
        rank,
      })),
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

export const mixedLeadingRoutes = (
  [
    { receiver: `core`, functionKey: false },
    { receiver: `query`, functionKey: false },
    { receiver: `query`, functionKey: true },
  ] as const
).flatMap((route) =>
  ([`initial joined`, `window move`] as const).flatMap((cut) =>
    ([`cursor`, `offset`] as const).flatMap((transport) =>
      ([`eager`, `off`] as const).flatMap((autoIndex) =>
        ([`asc`, `desc`] as const).flatMap((direction) =>
          ([`asc`, `desc`] as const).flatMap((tieDirection) =>
            ([`number`, `string`, `date`, `nullish`, `locale`] as const).map(
              (domain) => ({
                ...route,
                cut,
                transport,
                autoIndex,
                domain,
                direction,
                tieDirection,
                interstitial: false as const,
                textFirst: false as const,
                alternating: false as const,
              }),
            ),
          ),
        ),
      ),
    ),
  ),
)
export const mixedLeadingState = (
  h: Pick<
    MixedLeadingHistory,
    | `receiver`
    | `functionKey`
    | `cut`
    | `transport`
    | `autoIndex`
    | `domain`
    | `tieDirection`
    | `direction`
  >,
) =>
  `${h.receiver}${h.functionKey ? ` function key` : ``} ${h.cut} crosses a ${h.domain} leading tie via ${h.transport} with ${h.autoIndex} indexing${h.tieDirection === `desc` ? ` and descending ID tie-break` : ``}${h.direction === `desc` ? ` and descending rank` : ``}`
export const mixedLeadingConstructions = mixedLeadingRoutes.map((route) => ({
  name: mixedLeadingState(route),
  enters: [mixedLeadingState(route)],
  build: (base: MixedLeadingHistory): MixedLeadingHistory => ({
    ...base,
    ...route,
  }),
}))

type Answer = {
  ordered: boolean
  order: Array<{
    path: Array<string>
    options: Record<string, unknown>
  }>
  equality: boolean
  cursor: boolean
  cursorUsed: boolean
  offset: number
  limit: number | null
  rows: ReturnType<typeof observationRows>
}
type Window = {
  rows: Array<MixedLeadingRow>
  source: Array<MixedLeadingRow>
  status: string
  window: { offset: number; limit: number } | null
}
type ObservedWindow = Omit<Window, `rows` | `source`> & {
  rows: ReturnType<typeof observationRows>
  source: ReturnType<typeof observationRows>
}
let sequence = 0
const completedCut = `mixed-leading history completed`

export async function driveMixedLeading(
  h: MixedLeadingHistory,
  observe: (checkpoint: string, value: unknown) => void,
  factories: Partial<
    Record<MixedLeadingHistory[`receiver`], MixedLeadingSourceFactory>
  >,
): Promise<void> {
  observe(`history inputs`, h)
  if (!hasTotalMixedLeadingOrder(h))
    throw new Error(
      `Mixed-leading grammar violated its total-row-order premise`,
    )
  const backend = mixedLeadingRows(h)
  const answers: Array<Answer> = []
  const snapshotAtRequest: { read?: () => Window } = {}
  const continuationFacts: Array<RejectedTieFact> = []
  const answer = (options: LoadSubsetOptions) => {
    const usesCursor = h.transport === `cursor` && options.cursor !== undefined
    let rows = backend.filter(
      (row) =>
        (!options.where || evaluate(options.where, row) === true) &&
        (!usesCursor || evaluate(options.cursor!.whereFrom, row) === true),
    )
    if (options.orderBy?.length) {
      rows = [...rows].sort((a, b) =>
        compareRequestedRows(a, b, options.orderBy!),
      )
    }
    // Limit and offset constrain every demand, even if production omits order.
    // An unordered finite request must not receive a compensating full source.
    const offset = usesCursor ? 0 : (options.offset ?? 0)
    rows = rows.slice(
      offset,
      options.limit === undefined ? undefined : offset + options.limit,
    )
    if (h.rejectLeadingTie && options.cursor && options.orderBy?.length) {
      const tieSize = 2 * h.width + h.numericExtra + h.textExtra
      const source = snapshotAtRequest.read?.().source ?? []
      const tie = observationRows(backend.slice(0, tieSize))
      const belongsToTie = (row: (typeof tie)[number]) =>
        tie.some((expected) => isDeepStrictEqual(expected, row))
      const fact: RejectedTieFact = {
        orderedPrefixAnswerBefore: answers.some(
          (prior) =>
            prior.ordered &&
            !prior.cursor &&
            prior.offset === 0 &&
            prior.limit !== null &&
            prior.limit > 0 &&
            prior.rows.length > 0 &&
            prior.rows.every(belongsToTie),
        ),
        completeTieAnswerBefore: answers.some(
          (prior) =>
            prior.equality &&
            !prior.ordered &&
            prior.limit === null &&
            prior.rows.length === tieSize &&
            prior.rows.every(belongsToTie),
        ),
        sourceBefore: observationRows(source),
        cursorOnTie: backend
          .slice(0, tieSize)
          .map((row) => evaluate(options.cursor!.whereFrom, row) === true),
        cursorOnTail: backend
          .slice(tieSize)
          .map((row) => evaluate(options.cursor!.whereFrom, row) === true),
        cursorUsed: usesCursor,
        ordered: true,
        limit: options.limit ?? null,
        // Offset is diagnostic data, never a prerequisite for declared reach.
        // The wrong offset is the production behavior this adjunct must expose.
        offset: options.offset ?? 0,
        rows: observationRows(rows),
      }
      continuationFacts.push(fact)
      observe(`rejected leading tie continuation inputs`, fact)
    }
    answers.push({
      ordered: !!options.orderBy?.length,
      // IR nodes are runtime objects, not observation data. This grammar only
      // requests field references; retain their paths and plain option data.
      order: (options.orderBy ?? []).map(({ expression, compareOptions }) => {
        if (expression.type !== `ref`)
          throw new Error(`Unsupported mixed-leading provider order expression`)
        return {
          path: [...expression.path],
          options: { ...compareOptions },
        }
      }),
      equality: options.where?.type === `func` && options.where.name === `eq`,
      cursor: options.cursor !== undefined,
      cursorUsed: usesCursor,
      offset: options.offset ?? 0,
      limit: options.limit ?? null,
      rows: observationRows(rows),
    })
    return rows.map((row) => ({ ...row }))
  }
  const id = `mixed-leading-pagination-${sequence++}`
  const factory = factories[h.receiver]
  if (factory === undefined)
    throw new Error(`Missing ${h.receiver} mixed-leading receiving factory`)
  const resources = factory({ id, history: h, answer })
  snapshotAtRequest.read = resources.snapshot
  const numeric = h.width + h.numericExtra
  const snapshot = (cut: string) => {
    const observation = resources.snapshot()
    observe(cut, {
      ...observation,
      rows: observationRows(observation.rows),
      source: observationRows(observation.source),
    })
    return observation
  }
  // Fulfillment owes the completed window immediately. Capture in the same
  // await continuation; later timer turns could erase an early-resolution bug.
  const operation = async (
    cut: string,
    windowCut: string,
    call: () => unknown,
  ) => {
    try {
      await call()
    } catch (error) {
      observe(cut, { outcome: `rejected`, error: String(error) })
      throw error
    }
    observe(cut, { outcome: `fulfilled`, error: null })
    return snapshot(windowCut)
  }
  let primary: { error: unknown } | undefined
  try {
    let final = await operation(
      `initial preload outcome`,
      `initial ordered window`,
      resources.preload,
    )
    if (h.cut === `window move`)
      final = await operation(
        `window move outcome`,
        `moved ordered window`,
        resources.move,
      )
    observe(`exact provider answers`, answers)
    // Reach concerns the authored window and real acquisition path, not a
    // requirement to keep using scalar cursors after this defect is repaired.
    // A correct future full-source fallback may enter this state too.
    if (
      answers.length > 0 &&
      resources.functionKeyUsed() === h.functionKey &&
      final.window?.offset === (h.cut === `window move` ? numeric : 0) &&
      final.window.limit === h.width
    )
      observe(`reach`, mixedLeadingState(h))
    if (
      h.rejectLeadingTie &&
      final.status === `ready` &&
      final.window?.offset === 0 &&
      final.window.limit === h.width &&
      resources.functionKeyUsed() === h.functionKey &&
      continuationFacts.some((fact) => hasRejectedTieContinuation(h, fact))
    )
      observe(`reach`, rejectedLeadingTieState(h))
    observe(completedCut, true)
  } catch (error) {
    primary = { error }
  }
  const failures: Array<unknown> = []
  for (const cleanup of resources.cleanups)
    try {
      await cleanup()
    } catch (error) {
      failures.push(error)
    }
  if (primary !== undefined) {
    if (failures.length)
      throw new AggregateError(
        [primary.error, ...failures],
        `Mixed-leading history and cleanup failed`,
        { cause: primary.error },
      )
    throw primary.error
  }
  if (failures.length)
    throw new AggregateError(failures, `Mixed-leading cleanup failed`)
}

export function checkMixedLeading(
  h: MixedLeadingHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof mixedLeadingModel>,
): Verdict {
  for (const observed of trace) {
    if (observed.checkpoint.endsWith(` outcome`)) {
      const value = observed.value as { outcome: string }
      if (value.outcome !== `fulfilled`)
        return {
          kind: `violation`,
          law: `ordered operation outcome at ${observed.checkpoint}`,
          checkpoint: observed.checkpoint,
          difference: `A conforming complete provider must allow this ordered operation to fulfill.`,
        }
    }
    const rows =
      observed.checkpoint === `initial ordered window`
        ? expected.initial
        : observed.checkpoint === `moved ordered window`
          ? expected.final
          : undefined
    if (rows === undefined) continue
    const actual = observed.value as ObservedWindow
    if (
      actual.status !== `ready` ||
      actual.window === null ||
      !isDeepStrictEqual(actual.rows, rows)
    )
      return {
        kind: `violation`,
        law: `ordered window at ${observed.checkpoint}`,
        checkpoint: observed.checkpoint,
        difference: `Expected ready window ${JSON.stringify(rows)}; observed ${JSON.stringify(actual)}.`,
      }
    if (
      observed.checkpoint ===
      (h.cut === `window move`
        ? `moved ordered window`
        : `initial ordered window`)
    ) {
      const missing = expected.prefix.filter(
        (row) =>
          !actual.source.some((stored) => isDeepStrictEqual(stored, row)),
      )
      if (missing.length)
        return {
          kind: `violation`,
          law: `source prefix`,
          checkpoint: observed.checkpoint,
          difference: `Missing current source-prefix rows ${JSON.stringify(missing)}.`,
        }
    }
  }
  if (!trace.some((o) => o.checkpoint === completedCut && o.value === true))
    return { kind: `pass` }
  const cuts = [
    `initial preload outcome`,
    `initial ordered window`,
    `exact provider answers`,
    ...(h.cut === `window move`
      ? [`window move outcome`, `moved ordered window`]
      : []),
  ]
  if (cuts.some((cut) => !trace.some((o) => o.checkpoint === cut)))
    return {
      kind: `violation`,
      law: `mixed-leading observation completeness`,
      checkpoint: completedCut,
      difference: `A completed history omitted one of ${JSON.stringify(cuts)}.`,
    }
  const entered = new Set(
    trace.filter((o) => o.checkpoint === `reach`).map((o) => o.value),
  )
  // Every completed legal history owes its canonical receiving state. Derive
  // it from data so generated, reparsed and shrunk histories retain the same
  // obligation without depending on a construction's object identity.
  const required = [mixedLeadingState(h)]
  if (h.rejectLeadingTie) {
    required.push(rejectedLeadingTieState(h))
    const facts = trace.filter(
      (item) => item.checkpoint === `rejected leading tie continuation inputs`,
    )
    if (
      !facts.some((item) =>
        hasRejectedTieContinuation(h, item.value as RejectedTieFact),
      )
    )
      return {
        kind: `violation`,
        law: `constructed reach`,
        checkpoint: completedCut,
        difference: `Missing measured complete rejected tie and strict forward request: ${rejectedLeadingTieState(h)}`,
      }
  }
  const missing = required.filter((state) => !entered.has(state))
  return missing.length > 0
    ? {
        kind: `violation`,
        law: `constructed reach`,
        checkpoint: completedCut,
        difference: `Missing generated construction states: ${missing.join(`, `)}`,
      }
    : { kind: `pass` }
}

function corruptInitialTie(
  trace: ReadonlyArray<Observation>,
): ReadonlyArray<Observation> {
  const history = trace.find(
    ({ checkpoint }) => checkpoint === `history inputs`,
  )?.value as MixedLeadingHistory
  const rows = mixedLeadingRows(history)
  const firstGroup = history.width + history.numericExtra
  const tieSize = firstGroup + history.width + history.textExtra
  const wrongRows = rows.slice(0, tieSize).reverse().slice(0, history.width)
  return trace.map((observation) =>
    observation.checkpoint === `initial ordered window`
      ? {
          ...observation,
          value: { ...(observation.value as object), rows: wrongRows },
        }
      : observation,
  )
}

// Calibration changes observations, never the model. Bound offset controls
// retain clean completion on the original implementation, so rejecting these
// wrong answers does not depend on the cursor defect already failing a run.
export function mixedLeadingCalibrations(
  receiver: MixedLeadingHistory[`receiver`],
  factory: MixedLeadingSourceFactory,
): Array<Calibration<MixedLeadingHistory, MixedLeadingHistory>> {
  return (receiver === `core` ? [false] : [false, true]).flatMap(
    (functionKey) => {
      const route = {
        receiver,
        functionKey,
        cut: `window move` as const,
        transport: `offset` as const,
        autoIndex: `eager` as const,
        domain: `number` as const,
        interstitial: false,
        textFirst: false,
        tieDirection: `asc` as const,
        direction: `asc` as const,
        alternating: false,
      }
      const control = mixedLeadingState(route)
      const tieControl = mixedLeadingState({
        ...route,
        tieDirection: `desc`,
      })
      const prefix =
        receiver === `query`
          ? `${functionKey ? `function` : `static`} Query key: `
          : ``
      return [
        {
          name: `${prefix}rejects preload fulfillment before its actual work starts`,
          history: { constructed: control },
          law: `ordered window at initial ordered window`,
          driver: (history, observe) =>
            driveMixedLeading(history, observe, {
              [receiver]: (
                context: Parameters<MixedLeadingSourceFactory>[0],
              ) => {
                const resources = factory(context)
                let delayed: Promise<unknown> | undefined
                return {
                  ...resources,
                  preload: () => {
                    delayed = new Promise((resolve) =>
                      setTimeout(resolve, 0),
                    ).then(() => resources.preload())
                    // Keep the actual operation for cleanup even though this
                    // deliberately wrong public result claims completion now.
                    void delayed.catch(() => {})
                    return Promise.resolve()
                  },
                  cleanups: [() => delayed, ...resources.cleanups],
                }
              },
            }),
        },
        {
          name: `${prefix}rejects reversed explicit ID tie order`,
          history: { constructed: tieControl },
          law: `ordered window at initial ordered window`,
          corrupt: (trace) => corruptInitialTie(trace),
        },
        {
          name: `${prefix}rejects a wrong ordered window on the legal offset control`,
          history: { constructed: control },
          law: `ordered window at moved ordered window`,
          corrupt: (trace) =>
            trace.map((observation) =>
              observation.checkpoint === `moved ordered window`
                ? {
                    ...observation,
                    value: { ...(observation.value as object), rows: [] },
                  }
                : observation,
            ),
        },
        {
          name: `${prefix}rejects missing actual reach on the legal offset control`,
          history: { constructed: control },
          law: `constructed reach`,
          corrupt: (trace) =>
            trace.filter(({ checkpoint }) => checkpoint !== `reach`),
        },
        {
          name: `${prefix}rejects a missing completed window cut on the offset control`,
          history: { constructed: control },
          law: `mixed-leading observation completeness`,
          corrupt: (trace) =>
            trace.filter(
              ({ checkpoint }) => checkpoint !== `moved ordered window`,
            ),
        },
      ] satisfies Array<Calibration<MixedLeadingHistory, MixedLeadingHistory>>
    },
  )
}

// Registration stays beside the shared law. Each normal owner supplies only
// its receiving factory and literal production ownership; core imports no
// Query tests. Separate state sets keep receiving reach from being aggregated.
export function registerMixedLeadingHistories(options: {
  id: string
  receiver: MixedLeadingHistory[`receiver`]
  factory: MixedLeadingSourceFactory
  owns: ReadonlyArray<string>
}): void {
  const routes = mixedLeadingRoutes.filter(
    (route) => route.receiver === options.receiver,
  )
  const constructions = mixedLeadingConstructions.filter(
    (_, index) => mixedLeadingRoutes[index]!.receiver === options.receiver,
  )
  oracleProperty({
    id: options.id,
    law: {
      statement: `For every complete exact-demand provider, initial ordered loading and window moves publish the independently recomputed window and retain every required source-prefix row.`,
      authority: `Existing pagination-oracle.property.test.ts orderBy/limit law; query/live/ARCHITECTURE.md, Ordered requests, Initial demand and Atomic window publication; ordered-pagination-contract-2026-11-30.`,
      limits: `Homogeneous numeric, lexical string, Date, nullish/numeric and numeric-locale string leading ties; eager/off indexing; independent ascending/descending rank and unique-ID orders; widths 1–2; an initial LEFT-joined filter or one window move; controlled exact cursor/offset providers. Each receiving path has its own declared states. Unsupported mixed-type histories are archived under ordered-pagination-contract-2026-11-30. No provider-conformance, repair, transfer-cost, mutation, implicit-key or framework-host claim.`,
    },
    owns: options.owns,
    histories: {
      arbitrary: mixedLeadingHistoryFor(options.receiver),
      runs: 25,
      fixedSeeds: [20261124],
      states: routes.map(mixedLeadingState),
      constructed: constructions,
    },
    model: mixedLeadingModel,
    driver: (history, observe) =>
      driveMixedLeading(history, observe, {
        [options.receiver]: options.factory,
      }),
    check: checkMixedLeading,
    calibrations: mixedLeadingCalibrations(options.receiver, options.factory),
    timeout: 120_000,
  })
}

// Additive history adjunct for the existing window/source-prefix law. Every
// first leading tie is ineligible, so a later strict leading value is required.
// Existing mixed-leading arbitrariness, constructions, seeds and budgets are
// unchanged. The optional flag is stripped by this new arbitrary's unmapper.
type RejectedTieFact = {
  orderedPrefixAnswerBefore: boolean
  completeTieAnswerBefore: boolean
  sourceBefore: ReturnType<typeof observationRows>
  cursorOnTie: Array<boolean>
  cursorOnTail: Array<boolean>
  cursorUsed: boolean
  ordered: boolean
  limit: number | null
  offset: number
  rows: ReturnType<typeof observationRows>
}
function hasRejectedTieContinuation(
  h: MixedLeadingHistory,
  fact: RejectedTieFact,
): boolean {
  const tieSize = 2 * h.width + h.numericExtra + h.textExtra
  const tie = observationRows(mixedLeadingRows(h).slice(0, tieSize))
  return (
    fact.orderedPrefixAnswerBefore &&
    fact.completeTieAnswerBefore &&
    fact.ordered &&
    !fact.cursorUsed &&
    fact.limit !== null &&
    fact.limit > 0 &&
    tie.every((row) =>
      fact.sourceBefore.some((stored) => isDeepStrictEqual(stored, row)),
    ) &&
    fact.cursorOnTie.length === tieSize &&
    fact.cursorOnTie.every((accepted) => !accepted) &&
    fact.cursorOnTail.length === h.width &&
    fact.cursorOnTail.every(Boolean)
  )
}
function rejectedLeadingTieState(
  h: Pick<
    MixedLeadingHistory,
    `receiver` | `functionKey` | `direction` | `tieDirection` | `width`
  >,
): string {
  return `${h.receiver}${h.functionKey ? ` function key` : ``}: complete rejected number tie then strict ${h.direction} offset continuation and preload fulfillment, width ${h.width}, ${h.tieDirection} ID`
}
export function registerRejectedLeadingTieHistories(options: {
  id: string
  receiver: MixedLeadingHistory[`receiver`]
  factory: MixedLeadingSourceFactory
  owns: ReadonlyArray<string>
}): void {
  const arbitrary = mixedLeadingHistory.map(
    (base): MixedLeadingHistory => {
      const receiving =
        options.receiver === `core`
          ? { ...base, receiver: `core` as const, functionKey: false as const }
          : { ...base, receiver: `query` as const }
      return {
        ...receiving,
        cut: `initial joined`,
        domain: `number`,
        autoIndex: `eager`,
        transport: `offset`,
        rejectLeadingTie: true,
      }
    },
    (input) => {
      if (typeof input !== `object` || input === null)
        throw new Error(`Expected a rejected-leading-tie receiving history`)
      const history = input as MixedLeadingHistory
      const { rejectLeadingTie, ...base } = history
      if (
        rejectLeadingTie !== true ||
        history.receiver !== options.receiver ||
        history.cut !== `initial joined` ||
        history.domain !== `number` ||
        history.autoIndex !== `eager` ||
        history.transport !== `offset` ||
        !mixedLeadingHistory.canShrinkWithoutContext(base)
      )
        throw new Error(`Expected a rejected-leading-tie receiving history`)
      return base
    },
  )
  const routes = (
    options.receiver === `core` ? [false] : [false, true]
  ).flatMap((functionKey) =>
    ([`asc`, `desc`] as const).flatMap((direction) =>
      ([`asc`, `desc`] as const).flatMap((tieDirection) =>
        ([1, 2] as const).map((width) => ({
          receiver: options.receiver,
          functionKey,
          direction,
          tieDirection,
          width,
        })),
      ),
    ),
  )
  // The shared driver retains the existing leading-path reach emission. Widths
  // one and two share that path state but each has a distinct rejected-tie state.
  // Every construction must enter both; deduplicate only their declarations.
  const inheritedRouteState = (route: (typeof routes)[number]) =>
    mixedLeadingState({
      ...route,
      cut: `initial joined`,
      domain: `number`,
      autoIndex: `eager`,
      transport: `offset`,
    })
  const routeStates = (route: (typeof routes)[number]) => [
    inheritedRouteState(route),
    rejectedLeadingTieState(route),
  ]
  oracleProperty({
    id: options.id,
    law: {
      statement: `An initial joined window whose first complete leading tie is entirely rejected acquires later eligible rows before preload fulfills; offset continuation counts the complete applied source tie.`,
      authority: `Existing pagination orderBy/limit law; ARCHITECTURE.md Ordered requests, continuation and recovery, Initial demand and Atomic window publication.`,
      limits: `Finite homogeneous numeric ranks, explicit numeric ID tie order, eager indexing, exact offset-only controlled providers, widths1–2, one rejected leading tie of2P through2P+4rows followed byPeligible distinct ranks. Source core and native Query static/function factories share the existing ordinal model and check. No provider-conformance, work/transfer bound, mutation or arbitrary-domain claim.`,
    },
    owns: options.owns,
    histories: {
      arbitrary,
      runs: 25,
      fixedSeeds: [20261130],
      states: [...new Set(routes.flatMap(routeStates))],
      constructed: routes.map((route) => ({
        name: rejectedLeadingTieState(route),
        enters: routeStates(route),
        build: (base: MixedLeadingHistory): MixedLeadingHistory =>
          options.receiver === `core`
            ? { ...base, ...route, receiver: `core`, functionKey: false }
            : { ...base, ...route, receiver: `query` },
      })),
    },
    model: mixedLeadingModel,
    driver: (history, observe) =>
      driveMixedLeading(history, observe, {
        [options.receiver]: options.factory,
      }),
    check: checkMixedLeading,
    calibrations: routes.flatMap((route) => [
      {
        name: `rejects missing inherited leading-path reach: ${rejectedLeadingTieState(route)}`,
        history: { constructed: rejectedLeadingTieState(route) },
        law: `constructed reach`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter(
            (item) =>
              item.checkpoint !== `reach` ||
              item.value !== inheritedRouteState(route),
          ),
      },
      {
        name: `rejects missing complete-rejected-tie reach: ${rejectedLeadingTieState(route)}`,
        history: { constructed: rejectedLeadingTieState(route) },
        law: `constructed reach`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter(
            (item) =>
              item.checkpoint !== `reach` ||
              item.value !== rejectedLeadingTieState(route),
          ),
      },
      {
        name: `rejects a reach label without measured continuation facts: ${rejectedLeadingTieState(route)}`,
        history: { constructed: rejectedLeadingTieState(route) },
        law: `constructed reach`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter(
            (item) =>
              item.checkpoint !== `rejected leading tie continuation inputs`,
          ),
      },
    ]),
    timeout: 120_000,
  })
}
