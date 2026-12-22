/**
 * This oracle owns the Work promise of an indexed direct window move, checked
 * on the public rows, the continuation offset and the source keys the move
 * reads when `setWindow` settles. It owns the code its caller lists:
 * `src/query/live/ordered-source-loader.ts`, the source-prefix counts in
 * `src/collection/` and `src/utils/index-optimization.ts`, and
 * `ReverseIndex.read`.
 *
 * ```ts
 * live.utils.setWindow({ offset, limit }) // → the independently ordered window, with no read of an unrelated installed suffix, when the source is indexed
 *                                         // → a continuation offset that counts the complete confirmed source prefix, including the entire leading tie
 *                                         // → that count includes a required nullish head and rows a joined filter rejects, and excludes source-rejected rows
 * ```
 *
 * An indexed window move counts its confirmed source prefix without reading
 * an unrelated installed suffix. The count includes the entire leading tie;
 * it is not capped at the output window. These histories extend the primary
 * ordered-work grammar and use its native driver and independent array model.
 *
 * Several ordinary source rows separate the chosen window from designated far
 * rows. Index searches and boundary lookahead remain free; only visiting those
 * far rows during this fixture's direct move violates the indexed Work law.
 * The suffix can also contain null and undefined under nulls-last order.
 * Public index range-query results expose materializing that unrelated group
 * even if a caller discards it before source getters or snapshots see it.
 * The native equality-bucket iterable also records keys as production consumes
 * them. That includes equalityLookup's copy; the recorder never consumes the
 * iterable itself. Native reverse-read outputs identify positive reads filled
 * by earlier non-null rows without imposing a call-count or request-size law.
 * Equality yields stay attached to one logical reader call. An on-demand
 * local replay excludes keys its subscription already sent. The rank index
 * cannot exclude that opaque filter, so it may inspect the remaining nullish
 * candidates there. Callback keys establish that premise before the move;
 * returned fill or deficit does not determine the expected work. Provider
 * entry ends that local-selection phase. Confirmed-prefix and source reads
 * after it still exclude the designated unrelated suffix.
 * A real retained subscription installs the later range on demand. A joined
 * control needs a strict successor after a large leading tie and lets an honest
 * provider choose absolute offset transport instead of cursor transport. Moving
 * eligibility to the source predicate excludes rejected tie rows from that
 * count, even when another real subscription installed them.
 * A required nullish head crosses into the first non-null boundary and
 * counts toward the source prefix before a later window move.
 *
 * Authority: ARCHITECTURE.md, normative Work law 12 and Ordered requests,
 * continuation, and recovery. Limits: one native numeric-key source, a direct
 * numeric or standard finite-Date order, and a settled same/widening move.
 * Nested stored/fresh standard Date controls additionally reach the native
 * loadMore count before the requesting fence and the loadPage count inside it.
 * Passive instance-owned wrappers record existing marker/stamp/data slots and
 * returns already computed by the old path. They never call a getter,
 * extractor or comparator for a second diagnostic answer. Those internal
 * facts qualify a proposed refactor; they impose no product marker identity,
 * getter-count or cursor/index strategy. Public rows, offset and Work remain
 * the independent judgments.
 * Existing optimistic-window comparisons remain neighboring controls; these
 * histories claim no held-overlay, framework or external-server work bound.
 */
import fc from 'fast-check'
import { oracleProperty } from '../oracle-config.js'
import {
  observeComparison,
  recordedComparison,
} from './ordered-comparison-oracle.js'
import { fillerRows } from './ordered-work-model-oracle.js'
import type { EagerCase } from './ordered-work-model-oracle.js'
import type { DateMoveCountEntry } from './ordered-date-move-observation.js'
import type { Observation, Verdict } from '../oracle-property.js'

export type IndexedWindowMoveObservation = {
  dateAccessor?: `stored` | `fresh`
  physicalDirection?: `asc` | `desc`
  resultMode?: `literal` | `promise`
  countEntries?: Array<DateMoveCountEntry>
  physicalOptionsMatched?: boolean
  physicalDirectionMatched?: boolean
  providerResults?: Array<{
    target: boolean
    result: `literal` | `promise`
    appliedReceipt: `literal` | `promise`
  }>
  preparationWrites?: Array<{
    type: string
    key: number
    receipt: `literal` | `promise`
  }>
  indexed: boolean
  sourceMode: `eager` | `on-demand`
  orderTerms: number
  initiallyReady: boolean
  requested: { offset: number; limit: number }
  settled: { offset: number; limit: number } | undefined
  installedSourceKeys: Array<string | number>
  previouslyDeliveredSourceKeys: Array<string | number>
  installedFillerKeys: Array<string | number>
  installedNullishFillerKeys: Array<string | number>
  installedNullishSourceKeys: Array<string | number>
  queryNullsLast: boolean
  physicalNullsLast: boolean
  retainedFillerPeer: boolean
  retainedExcludedPeer: boolean
  iteratorKeys: Array<string | number>
  getterKeys: Array<string | number>
  snapshotKeys: Array<string | number>
  indexRangeResults: Array<{ reversed: boolean; keys: Array<string | number> }>
  equalityBucketReads: Array<{
    kind: `null` | `undefined` | `other`
    event: number
    readerCall: number | undefined
    keys: Array<string | number>
  }>
  nativeReaderCalls: Array<{
    event: number
    method: `takeReversed` | `takeReversedFromEnd`
    requested: number
    returnedKeys: Array<string | number>
    returnedNonNull?: number
  }>
  equalityObserverPreservesExactBucket: boolean
  logicalReaderCalls: Array<{
    id: number
    event: number
    method: `take` | `takeFromStart`
    requested: number
    localUnsentReplay: boolean
    returnedKeys: Array<string | number>
  }>
  requests: Array<{
    target: boolean
    ordered: boolean
    cursor: boolean
    offset: number | undefined
    limit: number | undefined
    keys: Array<number>
  }>
}

const fields = {
  path: fc.constantFrom(
    `sync` as const,
    `local-only` as const,
    `on-demand` as const,
  ),
  direction: fc.constantFrom(`asc` as const, `desc` as const),
  representation: fc.constantFrom(`number` as const, `Date` as const),
  transport: fc.constantFrom(`offset` as const, `cursor` as const),
  predicate: fc.constantFrom(`none` as const, `eligibility` as const),
  move: fc.constantFrom(`same` as const, `widen` as const),
  indexed: fc.boolean(),
  width: fc.integer({ min: 1, max: 3 }),
  offset: fc.integer({ min: 0, max: 1 }),
  fillers: fc.oneof(fc.constant(0), fc.integer({ min: 24, max: 80 })),
  firstId: fc.integer({ min: 0, max: 30 }),
  firstRank: fc.integer({ min: -5, max: 5 }),
  spacing: fc.integer({ min: 1, max: 3 }),
  tied: fc.boolean(),
  tieExtra: fc.integer({ min: 2, max: 6 }),
  baseMilliseconds: fc.integer({ min: -1_000_000, max: 1_000_000 }),
}
const moveHistory = fc.record(fields)
type MoveHistory = (typeof moveHistory extends fc.Arbitrary<infer H>
  ? H
  : never) & {
  filterLocation?: `joined` | `source`
  dateMove?: NonNullable<EagerCase[`dateMove`]>
  preparation?: `none` | `new-key` | `delete-leading` | `move-leading`
  nullishSuffix?: true
  leadingNullish?: true
  undefinedHead?: true
}
const nullableMoveHistory: fc.Arbitrary<MoveHistory> = fc.record({
  ...fields,
  nullishSuffix: fc.constant(true as const),
})
const workMoveHistory: fc.Arbitrary<MoveHistory> = fc.oneof(
  moveHistory,
  nullableMoveHistory,
)
const joinedFields = {
  ...fields,
  filterLocation: fc.constantFrom(`joined` as const, `source` as const),
  path: fc.constant(`on-demand` as const),
  predicate: fc.constant(`eligibility` as const),
  move: fc.constant(`widen` as const),
  indexed: fc.constant(true),
  tied: fc.constant(true),
}
const joinedHistory: fc.Arbitrary<MoveHistory> = fc.record(joinedFields)
const prefixMoveHistory: fc.Arbitrary<MoveHistory> = fc.oneof(
  joinedHistory,
  fc.record({ ...joinedFields, leadingNullish: fc.constant(true as const) }),
  fc.record({
    ...joinedFields,
    leadingNullish: fc.constant(true as const),
    undefinedHead: fc.constant(true as const),
  }),
)

// Extend, rather than replace, the original arbitrary's stored-number/Date
// language. Nested stored/fresh Date controls share each authored timestamp.
const dateMoveFields = {
  ...fields,
  representation: fc.constant(`Date` as const),
  path: fc.constant(`on-demand` as const),
  predicate: fc.constant(`eligibility` as const),
  move: fc.constant(`widen` as const),
  indexed: fc.constant(true),
  dateMove: fc.record({
    accessor: fc.constantFrom(`stored` as const, `fresh` as const),
    physicalDirection: fc.constantFrom(`asc` as const, `desc` as const),
    result: fc.constantFrom(`literal` as const, `promise` as const),
  }),
}
// False is represented by undefined. The inverse accepts only those original
// two values. The enclosing records also retain absent optional properties;
// absence and a present undefined property are distinct construction shapes.
const optionalTrue = fc.boolean().map(
  (value) => (value ? (true as const) : undefined),
  (value) => {
    if (value !== true && value !== undefined)
      throw new Error(`Expected true or undefined for an optional history flag`)
    return value === true
  },
)
const dateWorkFields = {
  ...dateMoveFields,
  tied: fc.constant(false),
  width: fc.constant(1),
  offset: fc.constant(0),
  fillers: fc.integer({ min: 24, max: 80 }),
  nullishSuffix: optionalTrue,
  preparation: fc.constantFrom(
    `none` as const,
    `new-key` as const,
    `delete-leading` as const,
    `move-leading` as const,
  ),
}
const dateWorkHistory: fc.Arbitrary<MoveHistory> = fc.record(dateWorkFields, {
  requiredKeys: (
    Object.keys(dateWorkFields) as Array<keyof typeof dateWorkFields>
  ).filter((key) => key !== `nullishSuffix`),
})
const datePrefixFields = {
  ...dateMoveFields,
  filterLocation: fc.constantFrom(`joined` as const, `source` as const),
  tied: fc.constant(true),
  leadingNullish: optionalTrue,
  undefinedHead: optionalTrue,
}
const datePrefixHistory: fc.Arbitrary<MoveHistory> = fc.record(
  datePrefixFields,
  {
    requiredKeys: (
      Object.keys(datePrefixFields) as Array<keyof typeof datePrefixFields>
    ).filter((key) => key !== `leadingNullish` && key !== `undefinedHead`),
  },
)

// The plan is fixture input, not a copy of the loader's count. Numeric model
// ranks retain their ordinal meaning when production receives finite Dates.
function movePlan(h: MoveHistory, joined = false) {
  const sourceFilteredTie = joined && h.filterLocation === `source`
  // The first prefix crosses the required nullish head into a non-null tie.
  // A null boundary would instead require full-source work.
  const nullishHead = joined && h.leadingNullish ? 1 : 0
  const width = joined ? nullishHead + 1 : h.width
  const offset = joined ? 0 : h.offset
  const tieCount = joined
    ? h.width + h.tieExtra + 3
    : h.tied
      ? width + offset + h.tieExtra
      : 1
  const sign = h.direction === `asc` ? 1 : -1
  // Date timestamps collapse signed zero, so the numeric abstraction does too.
  const rank = (position: number) =>
    sign * (h.firstRank + h.spacing * position) + 0
  const requested = {
    offset,
    limit: joined || h.move === `widen` ? width + 1 : width,
  }
  const initial = [
    ...(nullishHead
      ? [
          {
            id: h.firstId,
            rank: (h.undefinedHead ? undefined : null) as unknown as number,
            eligible: true,
          },
        ]
      : []),
    ...Array.from(
      { length: Math.max(tieCount + 7, offset + requested.limit + 4) },
      (_, i) => ({
        id: h.firstId + nullishHead + i,
        rank: rank(i < tieCount ? 0 : i - tieCount + 1),
        // With no source predicate these false values must remain visible. A
        // joined control instead keeps only one leading-tie member eligible.
        eligible: joined
          ? i === 0 || i >= tieCount
          : h.predicate !== `none` || i % 2 === 1,
      }),
    ),
  ]
  const firstPeerRow = initial[Math.max(tieCount, width + offset)]!
  const required = offset + requested.limit
  const separating = initial.slice(
    Math.max(tieCount, required) + 2,
    Math.max(tieCount, required) + 4,
  )
  const testCase: EagerCase = {
    path: joined ? `on-demand` : h.path,
    ...(h.dateMove ? { dateMove: h.dateMove } : {}),
    provider: `forward`,
    filter: joined && !sourceFilteredTie ? `joined` : `source`,
    ...(sourceFilteredTie ? { retainedExcludedPeer: true as const } : {}),
    ...(joined || h.predicate !== `none` ? {} : { sourcePredicate: `none` }),
    indexed: h.indexed,
    direction: h.direction,
    terms: 1,
    offset,
    limit: width,
    fillers: h.fillers,
    ...(h.nullishSuffix
      ? { fillerKind: `nullish` as const, nulls: `last` as const }
      : {}),
    initial,
    // Install separating rows as well as the far range, so a permitted
    // boundary lookahead encounters an ordinary installed row first.
    ...(!joined && h.path === `on-demand`
      ? { retainedFillerPeer: { fromRank: firstPeerRow.rank } }
      : {}),
    ...(joined && h.transport === `offset`
      ? { continuationTransport: `offset` as const }
      : {}),
    history: [
      ...(!joined && h.dateMove && h.preparation === `new-key`
        ? [
            {
              type: `upsert` as const,
              id: h.firstId + 100,
              rank: rank(100),
              eligible: true,
            },
          ]
        : !joined && h.dateMove && h.preparation === `delete-leading`
          ? [{ type: `delete` as const, id: h.firstId }]
          : !joined && h.dateMove && h.preparation === `move-leading`
            ? [
                {
                  type: `upsert` as const,
                  id: h.firstId,
                  rank: rank(100),
                  eligible: true,
                },
              ]
            : []),
      { type: `move`, ...requested },
    ],
  }
  return {
    testCase,
    requested,
    tieCount,
    prefixCount: nullishHead + (sourceFilteredTie ? 1 : tieCount),
    nullHeadKeys: initial.slice(0, nullishHead).map(({ id }) => id),
    // Model-only geometry: the head and raw tie are installed. Source-rejected
    // rows in this region do not count toward the source-predicate prefix.
    leadingRegionKeys: initial
      .slice(0, nullishHead + tieCount)
      .map(({ id }) => id),
    separatingKeys: separating.map(({ id }) => id),
    farKeys: fillerRows(
      h.direction,
      h.fillers,
      h.nullishSuffix ? `nullish` : undefined,
    ).map(({ id }) => id),
    dateBase: h.representation === `Date` ? h.baseMilliseconds : undefined,
  }
}

type Route = Pick<
  MoveHistory,
  | `path`
  | `direction`
  | `representation`
  | `predicate`
  | `move`
  | `indexed`
  | `nullishSuffix`
  | `dateMove`
  | `preparation`
>
const routes: Array<Route> = (
  [`sync`, `local-only`, `on-demand`] as const
).flatMap((path) =>
  ([`asc`, `desc`] as const).flatMap((direction) =>
    ([`number`, `Date`] as const).flatMap((representation) =>
      ([`none`, `eligibility`] as const).flatMap((predicate) =>
        ([`same`, `widen`] as const).map((move) => ({
          path,
          direction,
          representation,
          predicate,
          move,
          indexed: true,
        })),
      ),
    ),
  ),
)
const state = (h: Route) =>
  `${h.path} ${h.direction} ${h.representation} ${h.predicate} ${h.move} ${h.indexed ? `indexed` : `unindexed`} move${h.nullishSuffix ? ` nullish suffix last` : ``}${dateLabel(h)}`
const nullableRoutes = routes.map((route) => ({
  ...route,
  nullishSuffix: true as const,
}))
const dateControls = ([`stored`, `fresh`] as const).flatMap((accessor) =>
  ([`asc`, `desc`] as const).flatMap((physicalDirection) =>
    ([`literal`, `promise`] as const).map((result) => ({
      accessor,
      physicalDirection,
      result,
    })),
  ),
)
const dateWorkRoutes: Array<Route> = ([`asc`, `desc`] as const).flatMap(
  (direction) =>
    dateControls.flatMap((dateMove) =>
      [false, true].flatMap((nullish) =>
        ([`none`, `new-key`, `delete-leading`, `move-leading`] as const).map(
          (preparation) => ({
            path: `on-demand` as const,
            direction,
            representation: `Date` as const,
            predicate: `eligibility` as const,
            move: `widen` as const,
            indexed: true,
            dateMove,
            preparation,
            ...(nullish ? { nullishSuffix: true as const } : {}),
          }),
        ),
      ),
    ),
)
const dateLabel = (h: Pick<MoveHistory, `dateMove` | `preparation`>) =>
  h.dateMove
    ? ` ${h.dateMove.accessor} nested Date physical ${h.dateMove.physicalDirection} ${h.dateMove.result} reply${h.preparation ? ` after ${h.preparation}` : ``}`
    : ``
const fenceState = (label: string, fence: `loadMore` | `loadPage`) =>
  `${label}: native ${fence} count entry`
const requiredMoveStates = (
  label: string,
  h: Pick<MoveHistory, `direction` | `dateMove`>,
) =>
  h.dateMove
    ? [label, fenceState(label, `loadMore`), fenceState(label, `loadPage`)]
    : [label]
const allRoutes = [...routes, ...nullableRoutes, ...dateWorkRoutes]
const constructions = allRoutes.map((route) => ({
  name: state(route),
  enters: requiredMoveStates(state(route), route),
  build: (base: MoveHistory): MoveHistory => {
    const result = {
      ...base,
      ...route,
      fillers: base.fillers || 24,
      ...(route.dateMove ? { width: 1, offset: 0, tied: false } : {}),
    }
    // The first48 routes retain their exact numeric/Date suffix grammar.
    if (!route.nullishSuffix) delete result.nullishSuffix
    if (!route.dateMove) delete result.dateMove
    if (!route.preparation) delete result.preparation
    return result
  },
}))
const regression: MoveHistory = {
  path: `sync`,
  direction: `asc`,
  representation: `number`,
  transport: `offset`,
  predicate: `none`,
  move: `same`,
  indexed: true,
  width: 2,
  offset: 0,
  fillers: 64,
  firstId: 1,
  firstRank: 1,
  spacing: 1,
  tied: false,
  tieExtra: 2,
  baseMilliseconds: 0,
}
const joinedRoutes = ([`asc`, `desc`] as const).flatMap((direction) =>
  ([`number`, `Date`] as const).flatMap((representation) =>
    ([`offset`, `cursor`] as const).flatMap((transport) =>
      ([`joined`, `source`] as const).map((filterLocation) => ({
        direction,
        representation,
        transport,
        filterLocation,
      })),
    ),
  ),
)
const joinedState = (
  h: Pick<
    MoveHistory,
    | `direction`
    | `representation`
    | `transport`
    | `filterLocation`
    | `leadingNullish`
    | `undefinedHead`
    | `dateMove`
    | `preparation`
  >,
) =>
  `${h.direction} ${h.representation} ${h.transport} ${h.filterLocation} complete leading tie offset move${h.leadingNullish ? (h.undefinedHead ? ` undefined head` : ` nullish head`) : ``}${dateLabel(h)}`
const nullHeadRoutes = joinedRoutes.map((route) => ({
  ...route,
  leadingNullish: true as const,
}))
const undefinedHeadRoutes = nullHeadRoutes.map((route) => ({
  ...route,
  undefinedHead: true as const,
}))
const ordinaryPrefixRoutes = [
  ...joinedRoutes,
  ...nullHeadRoutes,
  ...undefinedHeadRoutes,
]
const datePrefixRoutes = ordinaryPrefixRoutes
  .filter(({ representation }) => representation === `Date`)
  .flatMap((route) => dateControls.map((dateMove) => ({ ...route, dateMove })))
const allPrefixRoutes = [...ordinaryPrefixRoutes, ...datePrefixRoutes]
const joinedConstructions = allPrefixRoutes.map((route) => ({
  name: joinedState(route),
  enters: requiredMoveStates(joinedState(route), route),
  build: (base: MoveHistory): MoveHistory => {
    const result: MoveHistory = {
      ...base,
      ...route,
      path: `on-demand`,
      predicate: `eligibility`,
      move: `widen`,
      indexed: true,
      tied: true,
    }
    if (!(`leadingNullish` in route)) delete result.leadingNullish
    if (!(`undefinedHead` in route)) delete result.undefinedHead
    if (!(`dateMove` in route)) delete result.dateMove
    delete result.preparation
    return result
  },
}))

function observedMove(observations: ReadonlyArray<Observation>) {
  return observations.find(
    ({ checkpoint }) => checkpoint === `window move source keys`,
  )?.value as IndexedWindowMoveObservation | undefined
}
const fail = (law: string, difference: string): Verdict => ({
  kind: `violation`,
  law,
  checkpoint: `window move source keys`,
  difference,
})

function checkMove(
  h: MoveHistory,
  observations: ReadonlyArray<Observation>,
  joined: boolean,
): Verdict {
  const prior = recordedComparison(h, observations)
  if (prior.kind === `violation`) return prior
  const actual = observedMove(observations)
  const plan = movePlan(h, joined)
  if (
    !actual ||
    actual.indexed !== h.indexed ||
    !actual.initiallyReady ||
    actual.orderTerms !== 1 ||
    (h.indexed && !actual.equalityObserverPreservesExactBucket) ||
    actual.sourceMode !==
      (joined || h.path === `on-demand` ? `on-demand` : `eager`) ||
    actual.requested.offset !== plan.requested.offset ||
    actual.requested.limit !== plan.requested.limit ||
    !actual.settled ||
    actual.settled.offset !== plan.requested.offset ||
    actual.settled.limit !== plan.requested.limit ||
    (h.leadingNullish &&
      (actual.queryNullsLast ||
        !plan.nullHeadKeys.every((key) =>
          actual.installedNullishSourceKeys.includes(key),
        ))) ||
    (h.nullishSuffix &&
      (!actual.queryNullsLast ||
        (h.indexed && !actual.physicalNullsLast) ||
        !plan.farKeys.every((key) =>
          actual.installedNullishFillerKeys.includes(key),
        ))) ||
    (!joined &&
      h.path === `on-demand` &&
      !actual.installedSourceKeys.every((key) =>
        actual.previouslyDeliveredSourceKeys.includes(key),
      )) ||
    !(joined
      ? plan.leadingRegionKeys.every((key) =>
          actual.installedSourceKeys.includes(key),
        ) &&
        (h.filterLocation !== `source` || actual.retainedExcludedPeer)
      : plan.farKeys.every((key) => actual.installedFillerKeys.includes(key)) &&
        plan.separatingKeys.every((key) =>
          actual.installedSourceKeys.includes(key),
        ) &&
        (h.path !== `on-demand` || actual.retainedFillerPeer))
  )
    return fail(
      `constructed reach`,
      `Missing native settled move, installed separating/suffix rows or index/peer premise`,
    )
  if (h.dateMove) {
    const entries = actual.countEntries ?? []
    const preparationType =
      h.preparation === `delete-leading`
        ? `delete`
        : h.preparation === `move-leading`
          ? `update`
          : `insert`
    const preparationKey =
      h.preparation === `new-key` ? h.firstId + 100 : h.firstId
    if (
      (h.preparation &&
        h.preparation !== `none` &&
        !actual.preparationWrites?.some(
          ({ type, key }) => type === preparationType && key === preparationKey,
        )) ||
      actual.dateAccessor !== h.dateMove.accessor ||
      actual.physicalDirection !== h.dateMove.physicalDirection ||
      actual.resultMode !== h.dateMove.result ||
      !actual.physicalOptionsMatched ||
      !actual.physicalDirectionMatched ||
      !actual.providerResults?.some(
        (result) => result.target && result.result === h.dateMove!.result,
      ) ||
      !([`loadMore`, `loadPage`] as const).every((fence) =>
        entries.some(
          (entry) =>
            entry.target &&
            entry.fence === fence &&
            entry.requesting === (fence === `loadPage`) &&
            entry.boundaryPresent &&
            entry.boundaryKnown &&
            entry.boundaryAccessor === h.dateMove!.accessor &&
            (h.dateMove!.accessor !== `fresh` || entry.boundaryGetterReads > 0),
        ),
      )
    )
      return fail(
        `constructed reach`,
        `Missing retained Date accessor at both native count fences`,
      )
  }
  if (joined) {
    const forward = actual.requests.find(
      ({ target, ordered, cursor }) => target && ordered && cursor,
    )
    if (!forward)
      return fail(
        `constructed reach`,
        `No target continuation after the complete leading tie: ${JSON.stringify(actual.requests)}`,
      )
    return forward.offset === plan.prefixCount
      ? { kind: `pass` }
      : fail(
          `complete source-prefix offset`,
          `Expected ${plan.prefixCount} source-predicate rows through the leading tie, observed offset ${String(forward.offset)}`,
        )
  }
  if (h.indexed) {
    const far = new Set(plan.farKeys)
    const visited = [
      ...actual.iteratorKeys,
      ...actual.getterKeys,
      ...actual.snapshotKeys,
      ...actual.indexRangeResults.flatMap(({ keys }) => keys),
      ...actual.equalityBucketReads.flatMap(({ keys, readerCall }) => {
        const call = actual.logicalReaderCalls.find(
          ({ id }) => id === readerCall,
        )
        // A peer's sync writes already reached this target. Its local replay
        // rejects every installed key as already sent. A rank index cannot
        // exclude that opaque predicate, so those candidates remain relevant.
        // Provider entry ends this phase; source reads after it stay judged.
        const unsentSearch =
          h.path === `on-demand` &&
          call?.localUnsentReplay &&
          call.requested > 0 &&
          actual.installedSourceKeys.every((key) =>
            actual.previouslyDeliveredSourceKeys.includes(key),
          )
        return unsentSearch ? [] : keys
      }),
    ].filter((key) => typeof key === `number` && far.has(key))
    if (visited.length)
      return fail(
        `indexed move unrelated suffix`,
        `Read unrelated installed suffix keys: ${JSON.stringify(visited)}`,
      )
  }
  return { kind: `pass` }
}

// Receiving support reuses this owner's grammar, plan, measured reach and
// complete-prefix judgment. The Query receiver admits the real adapter's
// Promise delivery only. Existing core histories and budgets stay unchanged.
export type IndexedWindowMoveHistory = MoveHistory
export type IndexedWindowMoveRun = (
  input: EagerCase,
  observeScan?: undefined,
  dateBaseMilliseconds?: number,
  observeMove?: (move: IndexedWindowMoveObservation) => void,
) => Promise<unknown>

export async function driveIndexedWindowMoveHistory(
  h: IndexedWindowMoveHistory,
  observe: (checkpoint: string, value: unknown) => void,
  joined: boolean,
  run: IndexedWindowMoveRun,
): Promise<void> {
  const plan = movePlan(h, joined)
  await observeComparison(h, observe, async () => {
    await run(plan.testCase, undefined, plan.dateBase, (move) => {
      observe(`window move source keys`, move)
      if (h.dateMove)
        for (const fence of [`loadMore`, `loadPage`] as const)
          if (
            move.countEntries?.some(
              (entry) =>
                entry.target &&
                entry.fence === fence &&
                entry.requesting === (fence === `loadPage`) &&
                entry.boundaryPresent &&
                entry.boundaryKnown &&
                entry.boundaryAccessor === h.dateMove!.accessor &&
                (h.dateMove!.accessor !== `fresh` ||
                  entry.boundaryGetterReads > 0),
            )
          )
            observe(
              `reach`,
              fenceState(joined ? joinedState(h) : state(h), fence),
            )
      // The common check judges every generated construction too. Reach
      // requires native facts rather than this history's route label.
      if (
        h.indexed &&
        (joined || h.fillers > 0) &&
        move.initiallyReady &&
        move.indexed === h.indexed &&
        move.orderTerms === 1 &&
        move.equalityObserverPreservesExactBucket &&
        move.sourceMode ===
          (joined || h.path === `on-demand` ? `on-demand` : `eager`) &&
        move.settled?.offset === plan.requested.offset &&
        move.settled.limit === plan.requested.limit &&
        (!h.leadingNullish ||
          (!move.queryNullsLast &&
            plan.nullHeadKeys.every((key) =>
              move.installedNullishSourceKeys.includes(key),
            ))) &&
        (!h.nullishSuffix ||
          (move.queryNullsLast &&
            move.physicalNullsLast &&
            plan.farKeys.every((key) =>
              move.installedNullishFillerKeys.includes(key),
            ))) &&
        (joined ||
          h.path !== `on-demand` ||
          move.installedSourceKeys.every((key) =>
            move.previouslyDeliveredSourceKeys.includes(key),
          )) &&
        (joined
          ? plan.leadingRegionKeys.every((key) =>
              move.installedSourceKeys.includes(key),
            ) &&
            (h.filterLocation !== `source` || move.retainedExcludedPeer)
          : plan.farKeys.every((key) =>
              move.installedFillerKeys.includes(key),
            ) &&
            plan.separatingKeys.every((key) =>
              move.installedSourceKeys.includes(key),
            ) &&
            (h.path !== `on-demand` || move.retainedFillerPeer)) &&
        (!joined ||
          move.requests.some(
            ({ target, ordered, cursor }) => target && ordered && cursor,
          ))
      )
        observe(`reach`, joined ? joinedState(h) : state(h))
    })
  })
}

export const datePrefixMoveReceiving = {
  arbitrary: datePrefixHistory.filter((h) => h.dateMove?.result === `promise`),
  constructions: joinedConstructions.filter(
    ({ build }) => build(regression).dateMove?.result === `promise`,
  ),
  plan: (h: IndexedWindowMoveHistory) => movePlan(h, true),
  label: joinedState,
  requiredStates: (h: IndexedWindowMoveHistory) =>
    requiredMoveStates(joinedState(h), h),
  model: recordedComparison,
  drive: (
    h: IndexedWindowMoveHistory,
    observe: (checkpoint: string, value: unknown) => void,
    run: IndexedWindowMoveRun,
  ) => driveIndexedWindowMoveHistory(h, observe, true, run),
  check: (
    h: IndexedWindowMoveHistory,
    observations: ReadonlyArray<Observation>,
  ) => checkMove(h, observations, true),
}

export function registerIndexedWindowMoveWorkHistories(options: {
  owns: ReadonlyArray<string>
  run: IndexedWindowMoveRun
}): void {
  const drive = (
    h: MoveHistory,
    observe: (checkpoint: string, value: unknown) => void,
    joined: boolean,
  ) => driveIndexedWindowMoveHistory(h, observe, joined, options.run)
  const missingFenceControls = (
    builders: typeof constructions | typeof joinedConstructions,
  ) =>
    builders
      .filter(({ build }) => build(regression).dateMove)
      .flatMap(({ name }) =>
        ([`loadMore`, `loadPage`] as const).map((fence) => ({
          name: `rejects absent ${fence} Date count in ${name}`,
          history: { constructed: name },
          law: `constructed reach`,
          corrupt: (observations: ReadonlyArray<Observation>) =>
            observations.map((observation) =>
              observation.checkpoint !== `window move source keys`
                ? observation
                : {
                    ...observation,
                    value: {
                      ...(observation.value as IndexedWindowMoveObservation),
                      countEntries: (
                        observation.value as IndexedWindowMoveObservation
                      ).countEntries?.filter((entry) => entry.fence !== fence),
                    },
                  },
            ),
        })),
      )
  oracleProperty({
    id: `ordered-work.indexed-window-move`,
    law: {
      statement: `An indexed direct window move keeps the independently ordered window while counting its confirmed prefix without reading an unrelated installed suffix beyond separating rows.`,
      authority: `ARCHITECTURE.md normative Work law12; Ordered requests, continuation, and recovery: explicit moves reuse indexed snapshots, count the confirmed prefix and do not advance it with unrelated later rows.`,
      limits: `Native sync/local-only and on-demand retained-peer sources, one finite number/standard Date order in either direction with optional nullish companions last, widths1–3 and same/widening moves, 24–80 far fillers after ordinary installed separating rows. Range-query output keys and actual equality-bucket yields record producer work; recorder copying is excluded. An on-demand local replay may test nullish candidates for its opaque already-sent filter; callback keys establish that premise, and provider entry ends that reader-call phase. Native outputs establish provenance without a call-count or size law. Index search and boundary lookahead are unrestricted. No held-overlay, framework or external-provider work claim.`,
    },
    owns: options.owns,
    histories: {
      arbitrary: fc.oneof(workMoveHistory, dateWorkHistory),
      runs: 24,
      fixedSeeds: [20261202],
      states: allRoutes.flatMap((route) =>
        requiredMoveStates(state(route), route),
      ),
      constructed: constructions,
      fixed: [
        {
          name: `unrelated installed suffix during a settled indexed move`,
          history: regression,
        },
        {
          name: `retained provider peer during a settled indexed move`,
          history: { ...regression, path: `on-demand` },
        },
        {
          name: `an indexed move with no far suffix`,
          history: { ...regression, fillers: 0 },
        },
        {
          name: `an unindexed move keeps its existing row law`,
          history: { ...regression, indexed: false, move: `widen` },
        },
        {
          name: `an unrelated nullish suffix sorts last during an indexed move`,
          history: { ...regression, nullishSuffix: true },
        },
      ],
    },
    label: state,
    model: (h, observations) => recordedComparison(h, observations),
    driver: (h, observe) => drive(h, observe, false),
    check: (h, observations) => checkMove(h, observations, false),
    calibrations: [
      ...missingFenceControls(constructions),
      ...([`loadMore`, `loadPage`] as const).map((fence) => ({
        name: `rejects ${fence} Date count with a contradictory requesting fact`,
        history: {
          constructed: constructions.find(
            ({ build }) => build(regression).dateMove,
          )!.name,
        },
        law: `constructed reach`,
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.map((observation) =>
            observation.checkpoint === `window move source keys`
              ? {
                  ...observation,
                  value: {
                    ...(observation.value as IndexedWindowMoveObservation),
                    countEntries: (
                      observation.value as IndexedWindowMoveObservation
                    ).countEntries?.map((entry) =>
                      entry.fence === fence
                        ? { ...entry, requesting: fence !== `loadPage` }
                        : entry,
                    ),
                  },
                }
              : observation,
          ),
      })),
      {
        name: `rejects a physical direction label without native direction agreement`,
        history: {
          constructed: constructions.find(
            ({ build }) =>
              build(regression).dateMove?.physicalDirection === `desc`,
          )!.name,
        },
        law: `constructed reach`,
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.map((observation) =>
            observation.checkpoint === `window move source keys`
              ? {
                  ...observation,
                  value: {
                    ...(observation.value as IndexedWindowMoveObservation),
                    physicalDirectionMatched: false,
                  },
                }
              : observation,
          ),
      },
      {
        name: `rejects an unproved Date physical reader`,
        history: {
          constructed: constructions.find(
            ({ build }) => build(regression).dateMove,
          )!.name,
        },
        law: `constructed reach`,
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.map((observation) =>
            observation.checkpoint === `window move source keys`
              ? {
                  ...observation,
                  value: {
                    ...(observation.value as IndexedWindowMoveObservation),
                    physicalOptionsMatched: false,
                  },
                }
              : observation,
          ),
      },
      {
        name: `rejects a missing actual Date provider result`,
        history: {
          constructed: constructions.find(
            ({ build }) => build(regression).dateMove,
          )!.name,
        },
        law: `constructed reach`,
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.map((observation) =>
            observation.checkpoint === `window move source keys`
              ? {
                  ...observation,
                  value: {
                    ...(observation.value as IndexedWindowMoveObservation),
                    providerResults: [],
                  },
                }
              : observation,
          ),
      },
      {
        name: `rejects an accessor label without native getter use`,
        history: {
          constructed: constructions.find(
            ({ build }) => build(regression).dateMove?.accessor === `fresh`,
          )!.name,
        },
        law: `constructed reach`,
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.map((observation) =>
            observation.checkpoint === `window move source keys`
              ? {
                  ...observation,
                  value: {
                    ...(observation.value as IndexedWindowMoveObservation),
                    countEntries: (
                      observation.value as IndexedWindowMoveObservation
                    ).countEntries?.map((entry) => ({
                      ...entry,
                      boundaryGetterReads: 0,
                    })),
                  },
                }
              : observation,
          ),
      },
      {
        name: `rejects a Date preparation label without its native write`,
        history: {
          constructed: constructions.find(
            ({ build }) =>
              build(regression).dateMove &&
              build(regression).preparation === `new-key`,
          )!.name,
        },
        law: `constructed reach`,
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.map((observation) =>
            observation.checkpoint === `window move source keys`
              ? {
                  ...observation,
                  value: {
                    ...(observation.value as IndexedWindowMoveObservation),
                    preparationWrites: [],
                  },
                }
              : observation,
          ),
      },
      ...constructions.map(({ name }) => ({
        name: `rejects absent native move in ${name}`,
        history: { constructed: name },
        law: `constructed reach`,
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.filter(
            ({ checkpoint }) => checkpoint !== `window move source keys`,
          ),
      })),
      {
        name: `rejects a far source iterator key`,
        history: { constructed: constructions[0]!.name },
        law: `indexed move unrelated suffix`,
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.map((observation) =>
            observation.checkpoint !== `window move source keys`
              ? observation
              : {
                  ...observation,
                  value: {
                    ...(observation.value as IndexedWindowMoveObservation),
                    iteratorKeys: [1000],
                  },
                },
          ),
      },
      {
        name: `rejects enumerating an unrelated nullish equality bucket`,
        history: { constructed: constructions[routes.length]!.name },
        law: `indexed move unrelated suffix`,
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.map((observation) =>
            observation.checkpoint !== `window move source keys`
              ? observation
              : {
                  ...observation,
                  value: {
                    ...(observation.value as IndexedWindowMoveObservation),
                    equalityBucketReads: [
                      {
                        event: 0,
                        readerCall: undefined,
                        kind: `null`,
                        keys: [1000],
                      },
                    ],
                  },
                },
          ),
      },
      {
        name: `rejects source-read work beside an allowed local replay`,
        history: {
          constructed: state(
            nullableRoutes.find(
              ({ path, direction, representation, predicate, move }) =>
                path === `on-demand` &&
                direction === `desc` &&
                representation === `number` &&
                predicate === `none` &&
                move === `widen`,
            )!,
          ),
        },
        law: `indexed move unrelated suffix`,
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.map((observation) => {
            if (observation.checkpoint !== `window move source keys`)
              return observation
            const move = observation.value as IndexedWindowMoveObservation
            return {
              ...observation,
              value: {
                ...move,
                logicalReaderCalls: [
                  ...move.logicalReaderCalls,
                  {
                    id: -1,
                    event: 0,
                    method: `takeFromStart`,
                    requested: 1,
                    localUnsentReplay: false,
                    returnedKeys: [],
                  },
                ],
                equalityBucketReads: [
                  ...move.equalityBucketReads,
                  { event: 1, readerCall: -1, kind: `null`, keys: [1000] },
                ],
              },
            }
          }),
      },
      {
        name: `rejects nullish work for a zero-count local replay`,
        history: {
          constructed: state(
            nullableRoutes.find(
              ({ path, direction, representation, predicate, move }) =>
                path === `on-demand` &&
                direction === `desc` &&
                representation === `number` &&
                predicate === `none` &&
                move === `widen`,
            )!,
          ),
        },
        law: `indexed move unrelated suffix`,
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.map((observation) => {
            if (observation.checkpoint !== `window move source keys`)
              return observation
            const move = observation.value as IndexedWindowMoveObservation
            return {
              ...observation,
              value: {
                ...move,
                logicalReaderCalls: [
                  ...move.logicalReaderCalls,
                  {
                    id: -2,
                    event: 0,
                    method: `take`,
                    requested: 0,
                    localUnsentReplay: true,
                    returnedKeys: [],
                  },
                ],
                equalityBucketReads: [
                  ...move.equalityBucketReads,
                  { event: 1, readerCall: -2, kind: `null`, keys: [1000] },
                ],
              },
            }
          }),
      },
      {
        name: `rejects materializing an unrelated nullish index range`,
        history: { constructed: constructions[routes.length]!.name },
        law: `indexed move unrelated suffix`,
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.map((observation) =>
            observation.checkpoint !== `window move source keys`
              ? observation
              : {
                  ...observation,
                  value: {
                    ...(observation.value as IndexedWindowMoveObservation),
                    indexRangeResults: [{ reversed: false, keys: [1000] }],
                  },
                },
          ),
      },
      {
        name: `rejects a far source getter key`,
        history: { constructed: constructions[0]!.name },
        law: `indexed move unrelated suffix`,
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.map((observation) =>
            observation.checkpoint !== `window move source keys`
              ? observation
              : {
                  ...observation,
                  value: {
                    ...(observation.value as IndexedWindowMoveObservation),
                    getterKeys: [1000],
                  },
                },
          ),
      },
      {
        name: `rejects a far ordered snapshot result`,
        history: { constructed: constructions[0]!.name },
        law: `indexed move unrelated suffix`,
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.map((observation) =>
            observation.checkpoint !== `window move source keys`
              ? observation
              : {
                  ...observation,
                  value: {
                    ...(observation.value as IndexedWindowMoveObservation),
                    snapshotKeys: [1000],
                  },
                },
          ),
      },
    ],
    timeout: 120_000,
  })
  oracleProperty({
    id: `ordered-work.leading-tie-move-offset`,
    law: {
      statement: `A continuation offset counts the complete confirmed source prefix within its source predicate, including a required nullish head and rows a joined filter rejects, excluding source-rejected rows.`,
      authority: `ARCHITECTURE.md Ordered requests, continuation, and recovery: the entire leading tie counts toward the confirmed source prefix, independently of output width and joined filtering. LoadSubsetOptions permits offset instead of cursor transport.`,
      limits: `One indexed on-demand source or LEFT join, one initially eligible tie member, an optional required null or undefined head followed by a non-null numeric/finite-Date tie, and one widening move through honest offset/cursor providers. Nested stored/fresh Date controls cross both physical directions and literal/Promise replies, with separately observed count entries. A real peer installs source-rejected tie rows. Existing row/publication comparisons judge the result.`,
    },
    owns: options.owns,
    histories: {
      arbitrary: fc.oneof(prefixMoveHistory, datePrefixHistory),
      runs: 24,
      fixedSeeds: [20261202],
      states: allPrefixRoutes.flatMap((route) =>
        requiredMoveStates(joinedState(route), route),
      ),
      constructed: joinedConstructions,
    },
    label: joinedState,
    model: (h, observations) => recordedComparison(h, observations),
    driver: (h, observe) => drive(h, observe, true),
    check: (h, observations) => checkMove(h, observations, true),
    calibrations: [
      ...missingFenceControls(joinedConstructions),
      ...joinedConstructions.map(({ name }) => ({
        name: `rejects absent complete-tie continuation in ${name}`,
        history: { constructed: name },
        law: `constructed reach`,
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.filter(
            ({ checkpoint }) => checkpoint !== `window move source keys`,
          ),
      })),
      {
        name: `rejects an output-width continuation offset`,
        history: { constructed: joinedConstructions[0]!.name },
        law: `complete source-prefix offset`,
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.map((observation) => {
            if (observation.checkpoint !== `window move source keys`)
              return observation
            const move = observation.value as IndexedWindowMoveObservation
            return {
              ...observation,
              value: {
                ...move,
                requests: move.requests.map((request) =>
                  request.target && request.ordered && request.cursor
                    ? { ...request, offset: 1 }
                    : request,
                ),
              },
            }
          }),
      },
      {
        name: `rejects omitting a required nullish prefix row`,
        history: {
          constructed: joinedState({
            ...joinedRoutes.find(({ direction }) => direction === `desc`)!,
            leadingNullish: true,
          }),
        },
        law: `complete source-prefix offset`,
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.map((observation) => {
            if (observation.checkpoint !== `window move source keys`)
              return observation
            const move = observation.value as IndexedWindowMoveObservation
            return {
              ...observation,
              value: {
                ...move,
                requests: move.requests.map((request) =>
                  request.target && request.ordered && request.cursor
                    ? { ...request, offset: (request.offset ?? 0) - 1 }
                    : request,
                ),
              },
            }
          }),
      },
      {
        name: `rejects omitting a required undefined prefix row`,
        history: {
          constructed: joinedState(
            undefinedHeadRoutes.find(({ direction }) => direction === `desc`)!,
          ),
        },
        law: `complete source-prefix offset`,
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.map((observation) => {
            if (observation.checkpoint !== `window move source keys`)
              return observation
            const move = observation.value as IndexedWindowMoveObservation
            return {
              ...observation,
              value: {
                ...move,
                requests: move.requests.map((request) =>
                  request.target && request.ordered && request.cursor
                    ? { ...request, offset: (request.offset ?? 0) - 1 }
                    : request,
                ),
              },
            }
          }),
      },
      {
        name: `rejects counting source-rejected installed tie rows`,
        history: { constructed: joinedConstructions[1]!.name },
        law: `complete source-prefix offset`,
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.map((observation) => {
            if (observation.checkpoint !== `window move source keys`)
              return observation
            const move = observation.value as IndexedWindowMoveObservation
            return {
              ...observation,
              value: {
                ...move,
                requests: move.requests.map((request) =>
                  request.target && request.ordered && request.cursor
                    ? { ...request, offset: move.installedSourceKeys.length }
                    : request,
                ),
              },
            }
          }),
      },
    ],
    timeout: 120_000,
  })
}
