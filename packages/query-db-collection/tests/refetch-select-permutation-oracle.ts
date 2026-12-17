/**
 * Query Collection's `select` extracts rows into a keyed Collection. Permuting
 * those same rows must preserve the ordered live-query window and its source
 * prefix after preload and each autonomous refetch. This companion registers
 * that receiving path for the primary ordered-prefix oracle.
 *
 * ```ts
 * select: (response) => response.items.slice().reverse() // → the same keyed rows
 * queryClient.invalidateQueries({ queryKey }) // → the same ordered window
 * // → no loadedSubsets:invalidated event when the backend is unchanged
 * ```
 * The Query Collection guide, "Handling Wrapped Query Responses", defines
 * select as row extraction into the normalized row store. Its ordered-prefix
 * report law requires changed membership or an earlier full authored endpoint.
 * Reordering extraction changes neither. Raw queryFn responses still fulfill
 * the complete requested filter, order, continuation and limit.
 *
 * The direct-subscription receiver keeps a complete three-row source whose
 * rank values are equal-depth Arrays with numeric or homogeneous-string
 * leaves. These selected domains use the existing Array comparison promises
 * and satisfy the SQL-style consistent resolved sort relation. Lexical,
 * numeric-locale and stable congruent-custom comparison remain distinct.
 * Select visits every extraction permutation while provider rows, applied
 * source values and report scope stay unchanged. This normal history scope
 * adds no recursive leaf-homogeneity requirement or mixed-Array admission rule.
 *
 * The original nontransitive lexical mixed recipe and all old run/reach data
 * remain historical evidence. The separately sealed six-domain mixed receiving
 * investigation remains conditional private research, neither newly admitted
 * nor declared unsupported by this split.
 *
 * Limits: one runtime and unchanged backend rows. The original live-query
 * receiver keeps distinct numeric ranks, widths 2–4 and offsets 0–1. The Array
 * receiver uses three complete rows, depths 1–3, both directions and starts,
 * all six concrete permutations over one or two cycles, and static/function
 * Query keys. It observes source values and reports without an Array live-query
 * window. Provider failures, optimistic holds, cursor continuation, followers,
 * framework hooks and latency remain outside scope.
 */
import fc from 'fast-check'
import {
  BTreeIndex,
  IR,
  createCollection,
  createLiveQueryCollection,
  getLoadSubsetDemandKey,
} from '@tanstack/db'
import { QueryClient } from '@tanstack/query-core'
import { oracleProperty } from '../../db/tests/oracle-config.js'
import { evaluateReferenceExpression } from '../../db/tests/reference-expression-oracle'
import { queryCollectionOptions } from '../src/query'
import {
  compareRows,
  expectedCoverage,
  expectedWindow,
} from './refetch-ordered-prefix-driver-oracle'
import { sameOrderedIds, settle } from './refetch-ordered-prefix-support'
import type { LoadSubsetOptions } from '@tanstack/db'
import type { QueryFunctionContext } from '@tanstack/query-core'
import type { Observation, Verdict } from '../../db/tests/oracle-config.js'
import type { Item, Scenario } from './refetch-ordered-prefix-driver-oracle'

// A round changes only extraction order. At least two alternating rounds
// reconstruct both ordered→reversed and reversed→ordered reanswers, regardless
// of the initial extraction. Width two is the minimal distinct-end witness.
// Removing width/rank variation loses neighboring page shapes; removing key
// form loses a public Query receiving path. Partial logical answers and row
// replacement are outside this grammar, rather than filtered out by the check.
const historyArbitrary = fc.record({
  firstId: fc.integer({ min: 0, max: 40 }),
  firstRank: fc.integer({ min: -5, max: 5 }),
  rankStep: fc.integer({ min: 1, max: 5 }),
  width: fc.integer({ min: 2, max: 4 }),
  offset: fc.integer({ min: 0, max: 1 }),
  functionKey: fc.boolean(),
  initiallyReversed: fc.boolean(),
  rounds: fc.integer({ min: 2, max: 4 }),
})
type ScalarHistory =
  typeof historyArbitrary extends fc.Arbitrary<infer H> ? H : never

// The new domain axis selects coherent numeric/homogeneous-string Arrays.
// All original primitive dimensions and run budgets remain; no generated-case
// filter or production classifier determines admissibility. Distinct-spelling
// locale/custom ties distinguish configured sort equivalence from exact value
// equality. The old nontransitive recipe and all six private mixed probes stay
// preserved in their exact source/evidence records. Selecting these normal
// controls is not a rule that Array leaves must be homogeneous.
const arrayDomains = [
  `numeric ties`,
  `numeric distinct`,
  `lexical string ties`,
  `lexical string distinct`,
  `locale numeric string ties`,
  `custom congruent string ties`,
] as const
const arrayHistoryArbitrary = fc.record({
  firstId: fc.integer({ min: -40, max: 40 }),
  idStep: fc.integer({ min: 1, max: 5 }),
  digit: fc.integer({ min: 2, max: 9 }),
  textTail: fc.integer({ min: 10, max: 19 }),
  depth: fc.integer({ min: 1, max: 3 }),
  direction: fc.constantFrom(`asc` as const, `desc` as const),
  functionKey: fc.boolean(),
  initiallyReversed: fc.boolean(),
  permutationOrder: fc.shuffledSubarray([0, 1, 2, 3, 4, 5], {
    minLength: 6,
    maxLength: 6,
  }),
  cycles: fc.integer({ min: 1, max: 2 }),
  domain: fc.constantFrom(...arrayDomains),
})
type ArrayHistory =
  typeof arrayHistoryArbitrary extends fc.Arbitrary<infer H> ? H : never
type History = ScalarHistory | ArrayHistory
type NestedArray = Array<number | string | NestedArray>
type SelectedRow = Omit<Item, `rank`> & { rank: number | NestedArray }
const isArrayHistory = (history: History): history is ArrayHistory =>
  `depth` in history
const arrayPermutationState = (
  history: Pick<
    ArrayHistory,
    `direction` | `depth` | `functionKey` | `initiallyReversed`
  >,
) =>
  `all six complete Array extractions at depth ${history.depth}, ${history.direction}, ${history.functionKey ? `function` : `static`} key, ${history.initiallyReversed ? `reversed` : `forward`} first extraction`
const arrayRoutes = ([`asc`, `desc`] as const).flatMap((direction) =>
  [1, 2, 3].flatMap((depth) =>
    [false, true].flatMap((functionKey) =>
      [false, true].map((initiallyReversed) => ({
        direction,
        depth,
        functionKey,
        initiallyReversed,
      })),
    ),
  ),
)
// Custom comparison is a stable configured input. It uses a numeric locale
// relation on the declared numeric-string leaves; it does not define WHERE
// equality or a serializable provider collation identity.
const arrayNumericStrings = (left: string, right: string) =>
  left.localeCompare(right, `en-US`, { numeric: true })
type ArrayCompareOptions = NonNullable<
  LoadSubsetOptions[`orderBy`]
>[number][`compareOptions`]
function arrayComparisonOptions(history: ArrayHistory): ArrayCompareOptions {
  const common = { direction: history.direction, nulls: `last` as const }
  if (history.domain === `locale numeric string ties`)
    return {
      ...common,
      stringSort: `locale`,
      locale: `en-US`,
      localeOptions: { numeric: true },
    }
  if (history.domain === `custom congruent string ties`)
    return { ...common, stringSort: `custom`, compare: arrayNumericStrings }
  return { ...common, stringSort: `lexical` }
}
const arrayDomainState = (
  history: Pick<
    ArrayHistory,
    `domain` | `direction` | `depth` | `functionKey` | `initiallyReversed`
  >,
) => `${history.domain}; ${arrayPermutationState(history)}`
const coherentArrayRoutes = arrayDomains.flatMap((domain) =>
  arrayRoutes.map((route) => ({ ...route, domain })),
)
// These ordinal classes are model facts, not a copy of recursive comparison.
// Direction reverses classes; source keys keep ascending order inside ties.
function arrayClasses(
  history: ArrayHistory,
): readonly [number, number, number] {
  switch (history.domain) {
    case `lexical string ties`:
      return [1, 1, 0]
    case `lexical string distinct`:
      return [0, 2, 1]
    case `numeric distinct`:
      return [0, 1, 2]
    default:
      return [0, 0, 1]
  }
}
function arrayRows(history: ArrayHistory): {
  a: SelectedRow
  b: SelectedRow
  c: SelectedRow
  raw: Array<SelectedRow>
} {
  const wrap = (value: number | string): NestedArray => {
    let result: NestedArray = [value]
    for (let level = 1; level < history.depth; level++) result = [result]
    return result
  }
  const row = (position: number, rank: NestedArray): SelectedRow => {
    const id = history.firstId + position * history.idStep
    return { id, rank, label: `row ${id}` }
  }
  const d = history.digit,
    tail = history.textTail
  const leaves: readonly [number | string, number | string, number | string] =
    history.domain === `numeric ties`
      ? [d, d, tail]
      : history.domain === `numeric distinct`
        ? [d - 1, d, tail]
        : history.domain === `lexical string ties`
          ? [String(d), String(d), String(tail)]
          : [
              history.domain === `lexical string distinct`
                ? `0${d}`
                : String(d),
              history.domain === `lexical string distinct`
                ? String(d)
                : `0${d}`,
              String(tail),
            ]
  const a = row(history.direction === `asc` ? 0 : 2, wrap(leaves[0]))
  const b = row(history.direction === `asc` ? 2 : 0, wrap(leaves[1]))
  const c = row(1, wrap(leaves[2]))
  const raw =
    history.domain === `lexical string ties`
      ? history.direction === `asc`
        ? [c, a, b]
        : [b, a, c]
      : history.domain === `lexical string distinct`
        ? history.direction === `asc`
          ? [a, c, b]
          : [b, c, a]
        : history.direction === `asc`
          ? [a, b, c]
          : [c, b, a]
  return { a, b, c, raw }
}

// Indices name the six concrete extraction orders, not endpoint states.
// The shuffled primitive list is rotated to preserve the two original starts.
// Each history then completes one or two cycles through all six; this keeps
// the third row from remaining artificially last in every checked extraction.
function arrayWalk(history: ArrayHistory): Array<number> {
  const start = history.permutationOrder.indexOf(
    history.initiallyReversed ? 1 : 0,
  )
  return [
    ...history.permutationOrder.slice(start),
    ...history.permutationOrder.slice(0, start),
  ]
}
function extractionRounds(history: History): number {
  return isArrayHistory(history) ? 6 * history.cycles : history.rounds
}
function permutationIds(
  roles: ReturnType<typeof arrayRows>,
  permutation: number,
): Array<number> {
  const { a, b, c } = roles
  const orders = [
    [a.id, b.id, c.id],
    [b.id, a.id, c.id],
    [a.id, c.id, b.id],
    [b.id, c.id, a.id],
    [c.id, a.id, b.id],
    [c.id, b.id, a.id],
  ]
  const ids = orders[permutation]
  if (!ids) throw new Error(`Unknown Array extraction permutation`)
  return ids
}

// This interpreter belongs to the controlled provider, not to the expected
// answer. It interprets actual configured Array requests in this grammar.
// The model below instead knows the three-row ordinal construction directly.
function compareArrayLeaves(
  left: number | string | NestedArray,
  right: number | string | NestedArray,
  options: ArrayCompareOptions,
): number {
  if (Array.isArray(left) && Array.isArray(right)) {
    for (let index = 0; index < Math.min(left.length, right.length); index++) {
      const compared = compareArrayLeaves(left[index]!, right[index]!, options)
      if (compared) return compared
    }
    return left.length - right.length
  }
  if (!Array.isArray(left) && !Array.isArray(right)) {
    if (typeof left === `string` && typeof right === `string`) {
      if (options.stringSort === `custom`) return options.compare(left, right)
      if (options.stringSort === `locale`)
        return left.localeCompare(right, options.locale, options.localeOptions)
    }
    return left < right ? -1 : left > right ? 1 : 0
  }
  throw new Error(`Array provider requires equal-depth primitive-leaf arrays`)
}
type ArrayAnswer = {
  request: {
    order: string
    direction: string
    stringSort: string | undefined
    limit: number | undefined
    offset: number | undefined
    cursor: boolean
    predicate: boolean
    locale: unknown
    numericLocale: boolean
    customReferenceMatches: boolean
  }
  valueSigns: Array<number>
  rows: Array<SelectedRow>
  forwardPairs: Array<number>
  sourceCount: number
}
function answerArrays(
  rows: ReadonlyArray<SelectedRow>,
  options: LoadSubsetOptions,
  answers: Array<ArrayAnswer>,
): Array<SelectedRow> {
  const predicate = options.where !== undefined
  const cursor = options.cursor !== undefined
  if (predicate || cursor || options.orderBy?.length !== 1)
    throw new Error(`Array provider requires one direct ordered scope`)
  const term = options.orderBy[0]!
  if (
    term.expression.type !== `ref` ||
    term.expression.path.join(`.`) !== `rank`
  )
    throw new Error(`Array provider requires its direct rank expression`)
  const compare = (left: SelectedRow, right: SelectedRow) => {
    const compared = compareArrayLeaves(
      left.rank,
      right.rank,
      term.compareOptions,
    )
    return (
      (term.compareOptions.direction === `desc` ? -compared : compared) ||
      left.id - right.id
    )
  }
  const ordered = rows.slice().sort(compare)
  const offset = options.offset ?? 0
  const selected = ordered.slice(
    offset,
    options.limit === undefined ? undefined : offset + options.limit,
  )
  const forwardPairs = selected.flatMap((left, index) =>
    selected.slice(index + 1).map((right) => compare(left, right)),
  )
  answers.push({
    request: {
      order: term.expression.path.join(`.`),
      direction: term.compareOptions.direction,
      stringSort: term.compareOptions.stringSort,
      limit: options.limit,
      offset: options.offset,
      cursor,
      predicate,
      locale:
        term.compareOptions.stringSort === `locale`
          ? term.compareOptions.locale
          : undefined,
      numericLocale:
        term.compareOptions.stringSort === `locale` &&
        (term.compareOptions.localeOptions as { numeric?: boolean } | undefined)
          ?.numeric === true,
      customReferenceMatches:
        term.compareOptions.stringSort !== `custom` ||
        term.compareOptions.compare === arrayNumericStrings,
    },
    // This is the controlled provider's actual resolved value relation. The
    // model compares it with independent ordinal classes over the full source.
    valueSigns: rows.flatMap((left) =>
      rows.map((right) => {
        const compared = compareArrayLeaves(
          left.rank,
          right.rank,
          term.compareOptions,
        )
        return (
          Math.sign(compared) *
          (term.compareOptions.direction === `desc` ? -1 : 1)
        )
      }),
    ),
    rows: selected.map((row) => structuredClone(row)),
    forwardPairs,
    sourceCount: rows.length,
  })
  return selected.map((row) => ({ ...row }))
}

const permutationState = (functionKey: boolean) =>
  `same ordered demand reanswered with permuted select rows and ${functionKey ? `function` : `static`} Query key`
const requirements = new WeakMap<History, ReadonlyArray<string>>()
const completedCheckpoint = `select permutation history completed`

// Reuse the primary owner's independent window and source-prefix computation.
// All rows have markers in this smaller receiving driver; no second window
// model or production comparator supplies an expected answer.
function reference(history: History) {
  if (isArrayHistory(history)) {
    const { a, b, c, raw } = arrayRows(history)
    const classes = arrayClasses(history)
    const ordinal = new Map([
      [a.id, classes[0]],
      [b.id, classes[1]],
      [c.id, classes[2]],
    ])
    // Every requested row is supplied. The exact complete source, rather than
    // a private endpoint representative, predicts membership and zero reports.
    return {
      scenario: undefined,
      backend: new Map(raw.map((row) => [row.id, row])),
      window: undefined,
      prefix: raw,
      providerRows: raw,
      providerValueSigns: raw.flatMap((left) =>
        raw.map(
          (right) =>
            Math.sign(ordinal.get(left.id)! - ordinal.get(right.id)!) *
            (history.direction === `desc` ? -1 : 1),
        ),
      ),
    }
  }
  const scenario: Scenario = {
    encoding: `cursor`,
    functionKey: history.functionKey,
    terms: 1,
    orderKey: `rank`,
    pageCap: undefined,
    limit: history.width,
    offset: history.offset,
  }
  const backend = new Map<number, Item>(
    Array.from({ length: history.width + history.offset + 2 }, (_, index) => {
      const item: Item = {
        id: history.firstId + index,
        rank: history.firstRank + index * history.rankStep,
        label: `row ${history.firstId + index}`,
      }
      return [item.id, item]
    }),
  )
  const markers = new Set(backend.keys())
  return {
    scenario,
    backend,
    window: expectedWindow(backend, markers, scenario),
    prefix: expectedCoverage(backend, markers, scenario),
    providerRows: undefined,
    providerValueSigns: undefined,
  }
}

type Snapshot = {
  window: Array<SelectedRow> | undefined
  source: Array<SelectedRow>
  reports: number
  arrayAnswers?: Array<ArrayAnswer>
  arrayExtractions?: Array<{
    permutation: number
    ids: Array<number>
    demand: string
  }>
}
type Response = {
  items: Array<SelectedRow>
  reversed: boolean
  demand: string
  permutation?: number
}
let sequence = 0

// The raw response is correctly ordered. Only the documented select boundary
// reverses its extracted row array. Every invalidation goes through real Query
// observers, result application, and the core loaded-subset report receiver.
async function drive(
  history: History,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const { backend, scenario } = reference(history)
  const id = `refetch-select-permutation-${sequence++}`
  const client = new QueryClient({
    defaultOptions: {
      queries: { gcTime: Infinity, retry: false, staleTime: Infinity },
    },
  })
  let reversed = history.initiallyReversed
  const walk = isArrayHistory(history) ? arrayWalk(history) : undefined
  let extractionStep = 0
  let reached = false
  const arrayAnswers: Array<ArrayAnswer> = []
  const arrayExtractions: NonNullable<Snapshot[`arrayExtractions`]> = []
  const previousExtractions = new Map<string, Array<number>>()
  // A history-local label preserves actual Query document identity without
  // recording the fresh source ID that changes between repeated histories.
  // Same/different requests remain observable; internal matching keeps real keys.
  const observedDemands = new Map<string, string>()
  // Every subset key extends the function builder's base key. An absent
  // demand names that base, rather than a distinct [id, undefined] document.
  const keyFor = (options: LoadSubsetOptions) => {
    const demand = getLoadSubsetDemandKey(options)
    return demand === undefined ? [id] : [id, demand]
  }
  const queryFn = (context: QueryFunctionContext): Response => {
    const options: LoadSubsetOptions = context.meta?.loadSubsetOptions ?? {}
    let rows: Array<SelectedRow>
    if (isArrayHistory(history)) {
      rows = answerArrays([...backend.values()], options, arrayAnswers)
    } else {
      const numericRows = [...backend.values()]
      if (
        !numericRows.every(
          (row): row is Item => typeof row.rank === `number`,
        ) ||
        scenario === undefined
      )
        throw new Error(`Numeric permutation provider requires numeric ranks`)
      const predicates = [options.where, options.cursor?.whereFrom].filter(
        (predicate) => predicate !== undefined,
      )
      let ordered = numericRows.filter((row) =>
        predicates.every(
          (predicate) => evaluateReferenceExpression(predicate, row) === true,
        ),
      )
      if (options.orderBy?.length) {
        ordered.sort((left, right) => compareRows(left, right, scenario))
        const offset = options.cursor ? 0 : (options.offset ?? 0)
        ordered = ordered.slice(
          offset,
          options.limit === undefined ? undefined : offset + options.limit,
        )
      }
      rows = ordered
    }
    return {
      items: rows.map((row) => ({ ...row })),
      reversed,
      demand: JSON.stringify(context.queryKey),
      ...(walk ? { permutation: walk[extractionStep % walk.length] } : {}),
    }
  }
  const source = createCollection(
    queryCollectionOptions<SelectedRow, typeof queryFn>({
      id,
      queryClient: client,
      queryKey: history.functionKey ? keyFor : [id],
      syncMode: `on-demand`,
      queryFn,
      select: (response) => {
        const roles = isArrayHistory(history) ? arrayRows(history) : undefined
        const requested = roles
          ? permutationIds(roles, response.permutation ?? -1)
          : undefined
        const rows = requested
          ? requested.map((rowId) => {
              const row = response.items.find((item) => item.id === rowId)
              if (!row)
                throw new Error(
                  `Array select cannot invent a missing source row`,
                )
              return row
            })
          : response.reversed
            ? response.items.slice().reverse()
            : response.items
        const ids = rows.map((row) => row.id)
        if (isArrayHistory(history)) {
          let demand = observedDemands.get(response.demand)
          if (demand === undefined) {
            demand = `demand ${observedDemands.size}`
            observedDemands.set(response.demand, demand)
          }
          arrayExtractions.push({
            permutation: response.permutation ?? -1,
            ids,
            demand,
          })
        }
        const previous = previousExtractions.get(response.demand)
        if (
          ids.length >= 2 &&
          previous !== undefined &&
          !sameOrderedIds(ids, previous) &&
          sameOrderedIds([...ids].sort(), [...previous].sort())
        ) {
          reached = true
        }
        previousExtractions.set(response.demand, ids)
        return rows
      },
      getKey: (row) => row.id,
      autoIndex: isArrayHistory(history) ? `off` : `eager`,
      defaultIndexType: BTreeIndex,
    }),
  )
  const window = isArrayHistory(history)
    ? undefined
    : createLiveQueryCollection((query) =>
        query
          .from({ item: source })
          .orderBy(({ item }) => item.rank, `desc`)
          .offset(history.offset)
          .limit(history.width)
          .select(({ item }) => item),
      )
  let reports = 0
  source.on(`loadedSubsets:invalidated`, () => reports++)
  const direct = isArrayHistory(history)
    ? source.subscribeChanges(() => {}, { includeInitialState: false })
    : undefined
  const plainRows = (rows: ReadonlyArray<SelectedRow>): Array<SelectedRow> =>
    rows.map(({ id: rowId, rank, label }) => ({ id: rowId, rank, label }))
  const snapshot = (checkpoint: string) => {
    const value: Snapshot = {
      window: window === undefined ? undefined : plainRows(window.toArray),
      source: plainRows(source.toArray),
      reports,
      ...(isArrayHistory(history)
        ? {
            arrayAnswers: structuredClone(arrayAnswers),
            arrayExtractions: structuredClone(arrayExtractions),
          }
        : {}),
    }
    observe(checkpoint, value)
    if (
      reached &&
      (!isArrayHistory(history) ||
        new Set(arrayExtractions.map((entry) => entry.permutation)).size === 6)
    ) {
      observe(
        `reach`,
        isArrayHistory(history)
          ? arrayPermutationState(history)
          : permutationState(history.functionKey),
      )
      if (isArrayHistory(history)) observe(`reach`, arrayDomainState(history))
    }
  }
  let primary: unknown
  let failed = false
  try {
    if (isArrayHistory(history)) {
      source.startSyncImmediate()
      let loaded: true | Promise<void> | undefined
      direct!.requestSnapshot({
        orderBy: [
          {
            expression: new IR.PropRef([`rank`]),
            compareOptions: arrayComparisonOptions(history),
          },
        ],
        limit: 3,
        onLoadSubsetResult: (result) => {
          loaded = result
        },
      })
      if (loaded === undefined)
        throw new Error(`Array snapshot supplied no load result`)
      await loaded
    } else {
      await window!.preload()
    }
    await settle()
    snapshot(`after preload`)
    for (let round = 0; round < extractionRounds(history); round++) {
      reversed = !reversed
      extractionStep++
      await client.invalidateQueries({ queryKey: [id] })
      await settle()
      snapshot(`after extraction change ${round + 1}`)
    }
    observe(completedCheckpoint, true)
  } catch (error) {
    failed = true
    primary = error
  }
  const failures: Array<unknown> = []
  for (const cleanup of [
    () => direct?.unsubscribe(),
    () => window?.cleanup(),
    () => source.cleanup(),
  ]) {
    try {
      await cleanup()
    } catch (error) {
      failures.push(error)
    }
  }
  try {
    client.clear()
  } catch (error) {
    failures.push(error)
  }
  if (failures.length > 0)
    throw new AggregateError(
      failed ? [primary, ...failures] : failures,
      `select permutation cleanup failed`,
      { cause: primary },
    )
  if (failed) throw primary
}

// Preserve ordered IDs, full covered values, and every report count at each
// settled checkpoint. A later refetch cannot erase an earlier spurious report.
// An interrupted trace still judges the snapshots it recorded. Only a completed
// history owes its constructed reach; otherwise the original driver error decides.
function check(
  history: History,
  observations: ReadonlyArray<Observation>,
  expected: ReturnType<typeof reference>,
): Verdict {
  for (const observation of observations) {
    if (
      observation.checkpoint === `reach` ||
      observation.checkpoint === completedCheckpoint
    )
      continue
    const actual = observation.value as Snapshot
    if (isArrayHistory(history)) {
      const answers = actual.arrayAnswers
      const invalid = answers?.some(
        (answer) =>
          answer.request.order !== `rank` ||
          answer.request.direction !== history.direction ||
          answer.request.stringSort !==
            arrayComparisonOptions(history).stringSort ||
          (history.domain === `locale numeric string ties` &&
            (answer.request.locale !== `en-US` ||
              !answer.request.numericLocale)) ||
          !answer.request.customReferenceMatches ||
          JSON.stringify(answer.valueSigns) !==
            JSON.stringify(expected.providerValueSigns) ||
          answer.request.limit !== 3 ||
          answer.request.offset !== undefined ||
          answer.request.cursor ||
          answer.request.predicate ||
          answer.sourceCount !== 3 ||
          answer.forwardPairs.length !== 3 ||
          Array.from(answer.forwardPairs).some(
            (order) => !Number.isFinite(order) || order >= 0,
          ) ||
          JSON.stringify(answer.rows) !== JSON.stringify(expected.providerRows),
      )
      if (!answers?.length || invalid)
        return {
          kind: `violation`,
          law: `truthful complete Array answer`,
          checkpoint: observation.checkpoint,
          difference: `Array answers must fulfill the actual complete rank request in the authored order: ${JSON.stringify(answers)}.`,
        }
      const roles = arrayRows(history)
      const extractions = actual.arrayExtractions
      if (
        !extractions?.length ||
        extractions[0]!.permutation !== (history.initiallyReversed ? 1 : 0) ||
        extractions.some(
          (entry) =>
            !Number.isInteger(entry.permutation) ||
            entry.permutation < 0 ||
            entry.permutation > 5 ||
            !sameOrderedIds(
              entry.ids,
              permutationIds(roles, entry.permutation),
            ),
        )
      )
        return {
          kind: `violation`,
          law: `Array extraction premise`,
          checkpoint: observation.checkpoint,
          difference: `The same three source rows must enter each recorded concrete extraction order: ${JSON.stringify(extractions)}.`,
        }
      if (
        actual.source.length !== expected.prefix.length ||
        actual.source.some((row) => !expected.backend.has(row.id))
      )
        return {
          kind: `violation`,
          law: `source prefix`,
          checkpoint: observation.checkpoint,
          difference: `The exhaustive Array receiver changed source membership: ${JSON.stringify(actual.source)}.`,
        }
    }
    if (
      expected.window !== undefined &&
      !sameOrderedIds(
        (actual.window ?? []).map((row) => row.id),
        expected.window,
      )
    )
      return {
        kind: `violation`,
        law: `ordered window`,
        checkpoint: observation.checkpoint,
        difference: `Expected window ${JSON.stringify(expected.window)}; received ${JSON.stringify(actual.window)}.`,
      }
    if (
      expected.window !== undefined &&
      (actual.window ?? []).some(
        (row) =>
          JSON.stringify(row) !== JSON.stringify(expected.backend.get(row.id)),
      )
    )
      return {
        kind: `violation`,
        law: `ordered window`,
        checkpoint: observation.checkpoint,
        difference: `Window values differ from the unchanged backend: ${JSON.stringify(actual.window)}.`,
      }
    const loaded = new Map(actual.source.map((row) => [row.id, row]))
    const missing = expected.prefix.filter(
      (row) => JSON.stringify(loaded.get(row.id)) !== JSON.stringify(row),
    )
    if (missing.length > 0)
      return {
        kind: `violation`,
        law: `source prefix`,
        checkpoint: observation.checkpoint,
        difference: `Source prefix lost current rows ${JSON.stringify(missing)}.`,
      }
    if (actual.reports !== 0)
      return {
        kind: `violation`,
        law: `report relevance`,
        checkpoint: observation.checkpoint,
        difference: `Unchanged keyed rows produced ${actual.reports} loaded-subset reports.`,
      }
  }
  if (
    !observations.some(
      (entry) =>
        entry.checkpoint === completedCheckpoint && entry.value === true,
    )
  )
    return { kind: `pass` }
  const expectedCuts = [
    `after preload`,
    ...Array.from(
      { length: extractionRounds(history) },
      (_, round) => `after extraction change ${round + 1}`,
    ),
  ]
  const recordedCuts = observations
    .filter(
      (entry) =>
        entry.checkpoint !== `reach` &&
        entry.checkpoint !== completedCheckpoint,
    )
    .map((entry) => entry.checkpoint)
  if (
    recordedCuts.length !== expectedCuts.length ||
    recordedCuts.some((cut, index) => cut !== expectedCuts[index])
  )
    return {
      kind: `violation`,
      law: `select snapshot completeness`,
      checkpoint: completedCheckpoint,
      difference: `A completed history requires snapshots ${JSON.stringify(expectedCuts)}; recorded ${JSON.stringify(recordedCuts)}.`,
    }
  if (isArrayHistory(history)) {
    const final = observations
      .filter((entry) => entry.checkpoint === expectedCuts.at(-1))
      .at(-1)?.value as Snapshot | undefined
    const actualExtractions = final?.arrayExtractions ?? []
    const visited = new Set(actualExtractions.map((entry) => entry.permutation))
    const missingPermutations = [0, 1, 2, 3, 4, 5].filter(
      (permutation) => !visited.has(permutation),
    )
    if (missingPermutations.length)
      return {
        kind: `violation`,
        law: `Array permutation reach`,
        checkpoint: completedCheckpoint,
        difference: `A complete generated walk must actually extract all six concrete orders; missing ${missingPermutations.join(`, `)}.`,
      }
    const planned = arrayWalk(history)
    const expectedWalk = Array.from(
      { length: extractionRounds(history) + 1 },
      (_, step) => planned[step % planned.length]!,
    )
    // A repeated evaluation of the same response is immaterial. Distinct
    // consecutive permutations must still follow the generated walk exactly.
    const walked = actualExtractions
      .filter(
        (entry, index) =>
          index === 0 ||
          entry.permutation !== actualExtractions[index - 1]!.permutation,
      )
      .map((entry) => entry.permutation)
    if (!sameOrderedIds(walked, expectedWalk))
      return {
        kind: `violation`,
        law: `Array extraction walk`,
        checkpoint: completedCheckpoint,
        difference: `Expected actual extraction walk ${JSON.stringify(expectedWalk)}; received ${JSON.stringify(walked)}.`,
      }
  }
  const reached = new Set(
    observations
      .filter((entry) => entry.checkpoint === `reach`)
      .map((o) => o.value),
  )
  const missing = (
    isArrayHistory(history)
      ? [arrayPermutationState(history), arrayDomainState(history)]
      : (requirements.get(history) ?? [])
  ).filter((state) => !reached.has(state))
  return missing.length
    ? {
        kind: `violation`,
        law: `constructed reach`,
        checkpoint: `select permutation reach`,
        difference: `Missing generated construction states: ${missing.join(`, `)}.`,
      }
    : { kind: `pass` }
}

export function registerRefetchSelectPermutationOracle(): void {
  oracleProperty({
    id: `query-db.refetch-select-permutation`,
    law: {
      statement: `Permuting select's extraction of unchanged exact-demand rows preserves the ordered window and source prefix and produces no loaded-subset report.`,
      authority: `Query Collection guide: Handling Wrapped Query Responses; LoadSubsetOptions and the primary ordered-prefix report-relevance law.`,
      limits: `One runtime, distinct numeric ranks, static/function Query keys, widths 2–4, offsets 0–1, and two to four alternating extraction changes. No backend change, provider failure, optimistic hold or framework host.`,
    },
    owns: [
      `src/query.ts#queryCollectionOptions`,
      `src/query-sync.ts`,
      `src/query-extensions.ts`,
    ],
    histories: {
      arbitrary: historyArbitrary,
      runs: 25,
      fixedSeeds: [20261124],
      states: [false, true].map(permutationState),
      constructed: [false, true].map((functionKey) => ({
        name: permutationState(functionKey),
        enters: [permutationState(functionKey)],
        build: (history: ScalarHistory): ScalarHistory => {
          const built = { ...history, functionKey }
          requirements.set(built, [permutationState(functionKey)])
          return built
        },
      })),
    },
    model: reference,
    driver: drive,
    check,
    calibrations: [
      {
        name: `rejects a spurious report after extraction changes`,
        history: { constructed: permutationState(false) },
        law: `report relevance`,
        corrupt: (observations) =>
          observations.map((observation) =>
            observation.checkpoint === `after extraction change 1`
              ? {
                  ...observation,
                  value: { ...(observation.value as Snapshot), reports: 1 },
                }
              : observation,
          ),
      },
      {
        name: `rejects a completed history without every snapshot`,
        history: { constructed: permutationState(false) },
        law: `select snapshot completeness`,
        corrupt: (observations) =>
          observations.filter(
            (observation) =>
              observation.checkpoint !== `after extraction change 1`,
          ),
      },
      {
        name: `rejects a generated construction without actual permutation`,
        history: { constructed: permutationState(false) },
        law: `constructed reach`,
        corrupt: (observations) =>
          observations.filter(
            (observation) => observation.checkpoint !== `reach`,
          ),
      },
    ],
    timeout: 120_000,
  })

  oracleProperty({
    id: `query-db.refetch-select-array-permutation`,
    law: {
      statement: `For an otherwise-supported complete ordered Array source with a consistent resolved comparison, permuting select extraction preserves its applied keyed rows and produces no loaded-subset report.`,
      authority: `Query Collection guide: Handling Wrapped Query Responses and Server pagination with live queries; ordered-pagination-contract-2026-11-30 report relevance; docs/contributing/oracle-reviews/2026-12-02-sql-sort-consistency.md maps the maintainer's affirmed SQL comparison direction and the existing numeric/homogeneous-string Array comparison scope.`,
      limits: `One runtime, exactly three rows, one exhaustive direct ordered subset, six constructed coherent numeric/homogeneous-string Array domains at depth 1–3, configured lexical/numeric-locale/congruent-custom comparison, both directions and extraction starts, static/function Query keys, and one or two generated cycles through all six permutations. This normal scope adds no recursive leaf-homogeneity rule and neither admits nor rejects coherent mixed Arrays; the separately sealed mixed-domain probes remain conditional research. No Array live-query window, cursor, backend mutation, optimistic hold, provider failure or framework host.`,
    },
    owns: [
      `src/query.ts#queryCollectionOptions`,
      `src/query-sync.ts`,
      `src/query-extensions.ts`,
    ],
    histories: {
      arbitrary: arrayHistoryArbitrary,
      runs: 25,
      fixedSeeds: [20261201],
      states: [
        ...arrayRoutes.map(arrayPermutationState),
        ...coherentArrayRoutes.map(arrayDomainState),
      ],
      constructed: [
        // Retain every original receiving identity and fresh builder.
        ...arrayRoutes.map((route) => ({
          name: arrayPermutationState(route),
          enters: [arrayPermutationState(route)],
          build: (base: ArrayHistory): ArrayHistory => ({
            ...base,
            ...route,
            domain: `numeric ties`,
          }),
        })),
        ...coherentArrayRoutes.map((route) => ({
          name: arrayDomainState(route),
          enters: [arrayPermutationState(route), arrayDomainState(route)],
          build: (base: ArrayHistory): ArrayHistory => ({ ...base, ...route }),
        })),
      ],
      fixed: [
        {
          name: `a coherent numeric Array source reverses its equal representatives`,
          history: {
            firstId: 1,
            idStep: 1,
            digit: 2,
            textTail: 10,
            depth: 1,
            direction: `asc`,
            functionKey: false,
            initiallyReversed: true,
            permutationOrder: [1, 0, 2, 3, 4, 5],
            cycles: 1,
            domain: `numeric ties`,
          },
        },
        {
          name: `the opposite coherent Array extraction start preserves report scope`,
          history: {
            firstId: 1,
            idStep: 1,
            digit: 2,
            textTail: 10,
            depth: 1,
            direction: `asc`,
            functionKey: false,
            initiallyReversed: false,
            permutationOrder: [0, 1, 2, 3, 4, 5],
            cycles: 1,
            domain: `numeric ties`,
          },
        },
        {
          name: `negative keys expose an extraction whose third row moves from the end`,
          history: {
            firstId: -40,
            idStep: 1,
            digit: 2,
            textTail: 10,
            depth: 1,
            direction: `asc`,
            functionKey: false,
            initiallyReversed: false,
            permutationOrder: [0, 2, 1, 3, 4, 5],
            cycles: 1,
            domain: `numeric ties`,
          },
        },
      ],
    },
    model: reference,
    driver: drive,
    check,
    calibrations: [
      ...coherentArrayRoutes.map((route) => ({
        name: `rejects missing coherent domain at ${arrayDomainState(route)}`,
        history: { constructed: arrayDomainState(route) },
        law: `constructed reach`,
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.filter(
            (observation) =>
              !(
                observation.checkpoint === `reach` &&
                observation.value === arrayDomainState(route)
              ),
          ),
      })),
      {
        name: `rejects a spurious report for coherent Array extraction`,
        history: { constructed: arrayDomainState(coherentArrayRoutes[0]!) },
        law: `report relevance`,
        corrupt: (observations) =>
          observations.map((observation) =>
            observation.checkpoint === `after extraction change 1`
              ? {
                  ...observation,
                  value: { ...(observation.value as Snapshot), reports: 1 },
                }
              : observation,
          ),
      },
      {
        name: `rejects a wrong resolved Array comparison relation`,
        history: { constructed: arrayDomainState(coherentArrayRoutes[0]!) },
        law: `truthful complete Array answer`,
        corrupt: (observations) =>
          observations.map((observation) => {
            if (observation.checkpoint !== `after extraction change 1`)
              return observation
            const snapshot = observation.value as Snapshot
            return {
              ...observation,
              value: {
                ...snapshot,
                arrayAnswers: snapshot.arrayAnswers?.map((answer) => ({
                  ...answer,
                  valueSigns: answer.valueSigns.map(() => 0),
                })),
              },
            }
          }),
      },
      ...arrayRoutes.map((route) => ({
        name: `rejects absent generated Array permutation at ${arrayPermutationState(route)}`,
        history: { constructed: arrayPermutationState(route) },
        law: `constructed reach`,
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.filter(
            (observation) => observation.checkpoint !== `reach`,
          ),
      })),
      ...arrayRoutes.map((route) => ({
        name: `rejects a generated Array walk without a concrete order at ${arrayPermutationState(route)}`,
        history: { constructed: arrayPermutationState(route) },
        law: `Array permutation reach`,
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.map((observation) => {
            if (
              observation.checkpoint === `reach` ||
              observation.checkpoint === completedCheckpoint
            )
              return observation
            const snapshot = observation.value as Snapshot
            return {
              ...observation,
              value: {
                ...snapshot,
                arrayExtractions: snapshot.arrayExtractions?.filter(
                  (entry) => entry.permutation !== 2,
                ),
              },
            }
          }),
      })),
      {
        name: `rejects a partial Array provider answer`,
        history: { constructed: arrayPermutationState(arrayRoutes[0]!) },
        law: `truthful complete Array answer`,
        corrupt: (observations) =>
          observations.map((observation) => {
            if (observation.checkpoint !== `after extraction change 1`)
              return observation
            const snapshot = observation.value as Snapshot
            return {
              ...observation,
              value: {
                ...snapshot,
                arrayAnswers: snapshot.arrayAnswers?.map((answer) => ({
                  ...answer,
                  rows: answer.rows.slice(1),
                })),
              },
            }
          }),
      },
      {
        name: `rejects the wrong actual Array request direction`,
        history: { constructed: arrayPermutationState(arrayRoutes[0]!) },
        law: `truthful complete Array answer`,
        corrupt: (observations) =>
          observations.map((observation) => {
            if (observation.checkpoint !== `after extraction change 1`)
              return observation
            const snapshot = observation.value as Snapshot
            return {
              ...observation,
              value: {
                ...snapshot,
                arrayAnswers: snapshot.arrayAnswers?.map((answer) => ({
                  ...answer,
                  request: {
                    ...answer.request,
                    direction:
                      answer.request.direction === `asc` ? `desc` : `asc`,
                  },
                })),
              },
            }
          }),
      },
    ],
    timeout: 120_000,
  })
}
