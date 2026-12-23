/**
 * This oracle owns an on-demand Query Collection's report law for an
 * autonomous refetch of one ordered page, checked on the Collection's
 * `loadedSubsets:invalidated` events and its source rows after the refetch
 * settles. It owns `src/query.ts#queryCollectionOptions`, `src/query-sync.ts`
 * and `src/query-extensions.ts`.
 *
 * ```ts
 * queryClient.refetchQueries({ queryKey: mainPageKey }) // → no loaded-subset invalidation, when the main page keeps its full endpoint and a retained peer ends no later
 *                                                       // → the same, for any order of the rows that select extracts
 *                                                       // → the complete main page applied, and its served prefix whole or reported, when its keys change before a later peer
 *                                                       // → string and number Collection keys of the same spelling stay distinct
 * ```
 *
 * An autonomous refetch whose full endpoint stays equal or later must not
 * report a page shift because a retained peer ends at or before it. This is
 * the primary ordered-prefix owner's negative report law. Endpoint selection
 * must also survive a documented permutation of `select`'s extracted rows.
 *
 * Each ordered column has one non-nullish value kind, as required by the
 * 2026-11-30 ordered-pagination contract decision. Number, string, and nullish
 * leading ties have interchangeable endpoint representatives. A numeric
 * secondary order distinguishes neighboring full-tuple endpoints. The provider
 * completes its order with the stable source key; extraction may permute rows.
 *
 * Histories retain two complete finite prefixes, delete one main-prefix row
 * before its unchanged endpoint, and refetch that exact Query. The peer is
 * earlier, has the same full endpoint, or shares an exhausted scope. The
 * authored main endpoint never moves. Thus zero reports and a complete new
 * main prefix follow independently of any production endpoint classifier.
 *
 * A separate generated branch changes source-key membership before a retained
 * later peer endpoint. The current main page still applies in full; any missing
 * row in the served prefix must be reported. Standard numeric keys include
 * NaN and both infinities, and remain distinct from string keys with the same
 * spelling. These are key identities, not mixed-kind authored sort values.
 *
 * This companion extends the primary Query oracle. It observes direct real
 * Query/Collection operations and the public invalidation event at their
 * settled cuts. It promises no framework timing, arbitrary mixed-kind order,
 * intermediate publication, provider failure, or external backend fidelity.
 */
import { isDeepStrictEqual } from 'node:util'
import fc from 'fast-check'
import { IR, createCollection, getLoadSubsetDemandKey } from '@tanstack/db'
import { QueryClient } from '@tanstack/query-core'
import { oracleProperty } from '../../db/tests/oracle-config.js'
import { queryCollectionOptions } from '../src/query'
import { settle } from './refetch-ordered-prefix-support'
import type { LoadSubsetOptions } from '@tanstack/db'
import type { QueryFunctionContext, QueryKey } from '@tanstack/query-core'
import type { Observation, Verdict } from '../../db/tests/oracle-config.js'

type Permutation = `ordered` | `separated ties` | `reverse`
type Peer = `earlier endpoint` | `equal endpoint` | `both exhausted`
type KeyKind = `number` | `string` | `mixed` | `NaN`
type ValueKind = `number` | `string` | `nullish`
type Row = {
  id: number
  sourceKey: number | string
  rank: number | string | null | undefined
  secondary: number
}
type History = {
  direction: `asc` | `desc`
  permutation: Permutation
  peer: Peer
  keyKind: KeyKind
  secondaryOrder: boolean
  valueKind: ValueKind
  functionKey: boolean
  digit: number
  firstKey: number
  keyStep: number
  payloadId: number
  stablePrefix: number
}

// The old grammar stays unchanged. The second property reuses this driver's
// ordinal source plan and comparisons, adding only a key-membership transition.
const collisionCases = [
  `NaN to positive infinity`,
  `NaN to negative infinity`,
  `positive infinity to NaN`,
  `positive infinity to negative infinity`,
  `negative infinity to NaN`,
  `negative infinity to positive infinity`,
  `number two to string two`,
  `string two to number two`,
  `NaN to string NaN`,
  `string NaN to NaN`,
  `positive infinity to string Infinity`,
  `string Infinity to positive infinity`,
  `negative infinity to string negative Infinity`,
  `string negative Infinity to negative infinity`,
] as const
type CollisionCase = (typeof collisionCases)[number]
type CollisionHistory = Pick<
  History,
  | `direction`
  | `permutation`
  | `secondaryOrder`
  | `functionKey`
  | `digit`
  | `firstKey`
  | `keyStep`
  | `payloadId`
  | `stablePrefix`
> & {
  valueKind: `number` | `string`
  keyCollision: CollisionCase
  moveGap: boolean
}
type CaseHistory = History | CollisionHistory
const isCollision = (h: CaseHistory): h is CollisionHistory =>
  `keyCollision` in h
const collisionHistory: fc.Arbitrary<CollisionHistory> = fc.record({
  direction: fc.constantFrom(`asc` as const, `desc` as const),
  permutation: fc.constantFrom<Permutation>(
    `ordered`,
    `separated ties`,
    `reverse`,
  ),
  secondaryOrder: fc.boolean(),
  valueKind: fc.constantFrom(`number` as const, `string` as const),
  functionKey: fc.boolean(),
  digit: fc.integer({ min: 2, max: 6 }),
  firstKey: fc.integer({ min: 0, max: 40 }),
  keyStep: fc.integer({ min: 1, max: 5 }),
  payloadId: fc.integer({ min: 0, max: 100 }),
  stablePrefix: fc.integer({ min: 0, max: 2 }),
  keyCollision: fc.constantFrom(...collisionCases),
  moveGap: fc.boolean(),
})
function collisionKeys(
  kind: CollisionCase,
): readonly [number | string, number | string] {
  switch (kind) {
    case `NaN to positive infinity`:
      return [Number.NaN, Number.POSITIVE_INFINITY]
    case `NaN to negative infinity`:
      return [Number.NaN, Number.NEGATIVE_INFINITY]
    case `positive infinity to NaN`:
      return [Number.POSITIVE_INFINITY, Number.NaN]
    case `positive infinity to negative infinity`:
      return [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]
    case `negative infinity to NaN`:
      return [Number.NEGATIVE_INFINITY, Number.NaN]
    case `negative infinity to positive infinity`:
      return [Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY]
    case `number two to string two`:
      return [2, `2`]
    case `string two to number two`:
      return [`2`, 2]
    case `NaN to string NaN`:
      return [Number.NaN, `NaN`]
    case `string NaN to NaN`:
      return [`NaN`, Number.NaN]
    case `positive infinity to string Infinity`:
      return [Number.POSITIVE_INFINITY, `Infinity`]
    case `string Infinity to positive infinity`:
      return [`Infinity`, Number.POSITIVE_INFINITY]
    case `negative infinity to string negative Infinity`:
      return [Number.NEGATIVE_INFINITY, `-Infinity`]
    case `string negative Infinity to negative infinity`:
      return [`-Infinity`, Number.NEGATIVE_INFINITY]
  }
}
// Observation tokens express Collection key identity without using JSON's
// lossy representation of nonfinite numbers. Numeric signed zeros name one
// Collection key; all other number/string classes remain distinct.
type KeyObservation =
  | { kind: `string`; value: string }
  | {
      kind: `number`
      value: number | `NaN` | `positive infinity` | `negative infinity`
    }
function observeKey(key: number | string): KeyObservation {
  if (typeof key === `string`) return { kind: `string`, value: key }
  return {
    kind: `number`,
    value: Number.isNaN(key)
      ? `NaN`
      : key === Number.POSITIVE_INFINITY
        ? `positive infinity`
        : key === Number.NEGATIVE_INFINITY
          ? `negative infinity`
          : key === 0
            ? 0
            : key,
  }
}
type ObservedRow = Omit<Row, `sourceKey`> & { sourceKey: KeyObservation }
type ObservedSourceRow = ObservedRow & { collectionKey: KeyObservation }
const observeRow = ({ id, rank, sourceKey, secondary }: Row): ObservedRow => ({
  id,
  rank,
  sourceKey: observeKey(sourceKey),
  secondary,
})
const expectedSourceRow = (row: Row): ObservedSourceRow => ({
  ...observeRow(row),
  collectionKey: observeKey(row.sourceKey),
})

// A positive key step gives distinct keys. The leading tail is one comparison
// class within a supported column domain. Null and undefined form the nullish
// class; they may accompany homogeneous number or string values. Source keys
// ascend through ties. Payload IDs descend and cannot replace source keys.
const history = fc.record({
  direction: fc.constantFrom(`asc` as const, `desc` as const),
  permutation: fc.constantFrom<Permutation>(
    `ordered`,
    `separated ties`,
    `reverse`,
  ),
  peer: fc.constantFrom<Peer>(
    `earlier endpoint`,
    `equal endpoint`,
    `both exhausted`,
  ),
  keyKind: fc.constantFrom<KeyKind>(`number`, `string`, `mixed`, `NaN`),
  secondaryOrder: fc.boolean(),
  valueKind: fc.constantFrom<ValueKind>(`number`, `string`, `nullish`),
  functionKey: fc.boolean(),
  digit: fc.integer({ min: 2, max: 6 }),
  firstKey: fc.integer({ min: 0, max: 40 }),
  keyStep: fc.integer({ min: 1, max: 5 }),
  payloadId: fc.integer({ min: 0, max: 100 }),
  stablePrefix: fc.integer({ min: 0, max: 2 }),
})

// ## Independent ordinal model
//
// The authored order is a stable prefix followed by three rows in one leading
// comparison class. An optional numeric secondary term separates those rows.
// Deleting the first tail row leaves the same endpoint and the same current
// main prefix. A peer ending no later cannot justify an invalidation report.
function plan(h: CaseHistory) {
  if (isCollision(h)) return collisionPlan(h)
  const keyAt = (index: number): number | string => {
    const value = h.firstKey + index * h.keyStep
    if (h.keyKind === `mixed`)
      return index === h.stablePrefix + 2
        ? h.firstKey + h.stablePrefix * h.keyStep
        : String(value).padStart(3, `0`)
    if (h.keyKind === `NaN`)
      return index === h.stablePrefix + 2 ? Number.NaN : value
    return h.keyKind === `number`
      ? value
      : `key-${String(value).padStart(3, `0`)}`
  }
  const rowAt = (index: number, rank: Row[`rank`]): Row => ({
    id: h.payloadId - index,
    sourceKey: keyAt(index),
    rank,
    secondary: index,
  })
  const stable = Array.from({ length: h.stablePrefix }, (_, index) =>
    rowAt(index, index % 2 === 0 ? null : undefined),
  )
  const tail = Array.from({ length: 3 }, (_, index) =>
    rowAt(
      h.stablePrefix + index,
      h.valueKind === `number`
        ? h.digit
        : h.valueKind === `string`
          ? String(h.digit)
          : index % 2 === 0
            ? null
            : undefined,
    ),
  )
  const before = [...stable, ...tail]
  const removed = tail[0]!
  const after = before.filter((row) => row.sourceKey !== removed.sourceKey)
  const width = before.length
  const mainLimit = width + (h.peer === `both exhausted` ? 1 : 0)
  const peerLimit =
    h.peer === `earlier endpoint`
      ? width - 1
      : h.peer === `equal endpoint`
        ? width + 1
        : width + 2
  const permutation =
    h.permutation === `ordered`
      ? before
      : h.permutation === `reverse`
        ? [...before].reverse()
        : [...stable, tail[0]!, tail[2]!, tail[1]!]
  return {
    before,
    after,
    removed,
    mainLimit,
    peerLimit,
    extractionOrder: permutation.map((row) => row.sourceKey),
  }
}

function collisionPlan(h: CollisionHistory) {
  const [fromKey, toKey] = collisionKeys(h.keyCollision)
  const rankAt = (ordinal: number): number | string => {
    const code = h.digit + (h.direction === `asc` ? ordinal : -ordinal)
    return h.valueKind === `number`
      ? code
      : `rank-${String(1000 + code).padStart(4, `0`)}`
  }
  const rowAt = (ordinal: number, sourceKey: number | string): Row => ({
    id: h.payloadId - ordinal,
    sourceKey,
    rank: rankAt(ordinal),
    secondary: ordinal,
  })
  const stable = Array.from({ length: h.stablePrefix }, (_, i) =>
    rowAt(i, 100 + h.firstKey + i * h.keyStep),
  )
  const removed = rowAt(h.stablePrefix, fromKey)
  const replacement = { ...removed, sourceKey: toKey }
  const gap = rowAt(h.stablePrefix + 1, 1000 + h.firstKey)
  const later = rowAt(h.stablePrefix + 2, 2000 + h.firstKey)
  const before = [...stable, removed, later]
  const after = [...stable, replacement, ...(h.moveGap ? [gap] : []), later]
  const extraction =
    h.permutation === `ordered`
      ? before
      : h.permutation === `reverse`
        ? [...before].reverse()
        : [
            before[0]!,
            ...before.slice(1, -1).reverse(),
            before[before.length - 1]!,
          ]
  return {
    before,
    after,
    removed,
    mainLimit: stable.length + 1,
    peerLimit: stable.length + 2,
    extractionOrder: extraction.map((row) => row.sourceKey),
  }
}

// Source keys have their own comparison domain: strings precede numbers,
// strings use code-unit order, and NaN follows finite numeric keys. This is
// the existing IVM compareKeys contract, also received by pagination's NaN-key
// witness. In mixed histories F has a numeric string key and L has the same
// number as its key; coercive value comparison cannot distinguish them.
// This independent key-domain rank validates the authored order, without
// importing the production key comparator into the model or provider.
function keyOrder(a: Row[`sourceKey`], b: Row[`sourceKey`]): number {
  const domain = (key: Row[`sourceKey`]) =>
    typeof key === `string` ? 0 : Number.isNaN(key) ? 2 : 1
  const typeOrder = domain(a) - domain(b)
  return typeOrder || (a < b ? -1 : a > b ? 1 : 0)
}

// This validates the grammar's finite-order premise using primitive relations,
// independently of production comparison/index/cursor helpers. It is not the
// expected report computation, which follows directly from the authored plan.
function compareValues(a: Row[`rank`], b: Row[`rank`]): number {
  if (a == null || b == null) return a == null ? (b == null ? 0 : -1) : 1
  return a < b ? -1 : a > b ? 1 : 0
}
function compareRows(a: Row, b: Row, h: CaseHistory): number {
  const leading = compareValues(a.rank, b.rank)
  return (
    (a.rank == null || b.rank == null || h.direction === `asc`
      ? leading
      : -leading) ||
    (h.secondaryOrder ? a.secondary - b.secondary : 0) ||
    keyOrder(a.sourceKey, b.sourceKey)
  )
}
function totalRowOrder(h: CaseHistory): boolean {
  const authored = plan(h)
  const phases = isCollision(h)
    ? [authored.before, authored.after]
    : [authored.before]
  return phases.every((rows) =>
    rows.every(
      (a, index) =>
        compareRows(a, a, h) === 0 &&
        (index === 0 || compareRows(rows[index - 1]!, a, h) < 0) &&
        rows.every(
          (b) =>
            Math.sign(compareRows(a, b, h)) ===
              -Math.sign(compareRows(b, a, h)) &&
            rows.every(
              (c) =>
                !(compareRows(a, b, h) <= 0 && compareRows(b, c, h) <= 0) ||
                compareRows(a, c, h) <= 0,
            ),
        ),
    ),
  )
}

type Route = Pick<
  History,
  | `direction`
  | `permutation`
  | `peer`
  | `valueKind`
  | `secondaryOrder`
  | `functionKey`
>
// The retired mixed-value witnesses are preserved in review evidence. These
// 216 constructions enforce each supported rank domain, peer geometry,
// extraction shape, authored term count, direction, and Query key form. Source
// keys still vary across number, string, mixed, and NaN identity domains; they
// are never a mixed-kind authored sort column.
const routes: Array<Route> = ([`asc`, `desc`] as const).flatMap((direction) =>
  ([`ordered`, `separated ties`, `reverse`] as const).flatMap((permutation) =>
    ([`earlier endpoint`, `equal endpoint`, `both exhausted`] as const).flatMap(
      (peer) =>
        ([`number`, `string`, `nullish`] as const).flatMap((valueKind) =>
          [false, true].flatMap((secondaryOrder) =>
            [false, true].map((functionKey) => ({
              direction,
              permutation,
              peer,
              valueKind,
              secondaryOrder,
              functionKey,
            })),
          ),
        ),
    ),
  ),
)
const stateName = (h: Route) =>
  `${h.direction}, ${h.permutation}, ${h.peer}, ${h.valueKind} rank, ${h.secondaryOrder ? `two` : `one`} authored terms, ${h.functionKey ? `function` : `static`} Query key`

type CollisionRoute = Pick<
  CollisionHistory,
  `keyCollision` | `functionKey` | `permutation` | `moveGap`
>
const collisionStateName = (h: CollisionRoute) =>
  `${h.keyCollision}, ${h.functionKey ? `function` : `static`} Query key, ${h.permutation}, ${h.moveGap ? `unseen gap before a later peer` : `whole prefix control`}`
// The arbitrary permits both prefix geometries for every key transition and
// extraction shape. Declare and construct that complete product so a legal
// generated whole-prefix control cannot enter an undeclared state.
const collisionRoutes: Array<CollisionRoute> = collisionCases.flatMap(
  (keyCollision) =>
    [false, true].flatMap((functionKey) =>
      ([`ordered`, `separated ties`, `reverse`] as const).flatMap(
        (permutation) =>
          [true, false].map((moveGap) => ({
            keyCollision,
            functionKey,
            permutation,
            moveGap,
          })),
      ),
    ),
)
const historyStateName = (h: CaseHistory) =>
  isCollision(h) ? collisionStateName(h) : stateName(h)
function model(h: CaseHistory): {
  prefix: Array<ObservedSourceRow>
  mainPrefix: Array<ObservedSourceRow>
  boundary?: { from: ObservedRow; to: ObservedRow }
} {
  const authored = plan(h)
  return {
    prefix: authored.after
      .slice(0, Math.max(authored.mainLimit, authored.peerLimit))
      .map(expectedSourceRow),
    mainPrefix: authored.after
      .slice(0, authored.mainLimit)
      .map(expectedSourceRow),
    ...(isCollision(h)
      ? {
          boundary: {
            from: observeRow(authored.before[authored.mainLimit - 1]!),
            to: observeRow(authored.after[authored.mainLimit - 1]!),
          },
        }
      : {}),
  }
}

type Answer = { limit: number; rows: Array<Row> }
type ProviderRead = Answer & { phase: `before` | `after`; queryKey: QueryKey }
type Extraction = Answer & { inputRows: Array<Row> }
type Result = {
  outcome: `fulfilled` | `rejected`
  error: string | null
  started?: boolean
}
let sequence = 0

// ## Production driver and receiving path
//
// Two direct subscriptions exercise real Query observers and result application.
// The provider interprets actual requested fields/directions, sorts before its
// finite slice, and supplies ascending source-key ties. Select only permutes the
// main Query's extracted rows. No live-query loader can suppress the report.
async function drive(
  h: CaseHistory,
  observe: (cut: string, value: unknown) => void,
) {
  const authored = plan(h)
  if (isCollision(h)) observe(`key membership history`, h)
  const extractionPosition = new Map(
    authored.extractionOrder.map((key, index) => [key, index]),
  )
  if (isCollision(h)) {
    const [fromKey, toKey] = collisionKeys(h.keyCollision)
    // A key replacement keeps the same authored row position in select.
    extractionPosition.set(toKey, extractionPosition.get(fromKey)!)
  }
  const extractionOrder = (a: Row, b: Row) =>
    extractionPosition.get(a.sourceKey)! - extractionPosition.get(b.sourceKey)!
  observe(`total row order`, totalRowOrder(h))
  if (!totalRowOrder(h))
    throw new Error(`The implicit-endpoint grammar is not a total row order`)
  let backend = authored.before
  const id = `refetch-implicit-endpoint-${sequence++}`
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
    },
  })
  let functionCalls = 0
  let reports = 0
  let mainKey: QueryKey | undefined
  const answers: Array<ProviderRead> = []
  const extractions: Array<Extraction> = []
  const initialReads: Partial<Record<`main` | `peer`, Array<ProviderRead>>> = {}
  const requestedOrders: Array<LoadSubsetOptions[`orderBy`]> = []
  const queryKey = (options: LoadSubsetOptions): QueryKey => {
    functionCalls++
    const demand = getLoadSubsetDemandKey(options)
    return demand === undefined ? [id] : [id, demand]
  }
  const queryFn = (context: QueryFunctionContext): Answer => {
    const options = context.meta?.loadSubsetOptions
    if (
      !options?.orderBy?.length ||
      options.limit === undefined ||
      !Number.isSafeInteger(options.limit) ||
      options.limit < 0 ||
      options.where ||
      options.cursor ||
      options.offset
    )
      throw new Error(
        `The implicit-endpoint provider requires an ordered prefix`,
      )
    const orderBy = options.orderBy
    for (const term of orderBy) {
      if (
        term.compareOptions.stringSort !== `lexical` ||
        term.compareOptions.nulls !== `first`
      )
        throw new Error(
          `The implicit-endpoint provider requires lexical/nulls-first order`,
        )
    }
    requestedOrders.push(orderBy)
    const read = (row: Row, expression: IR.BasicExpression) => {
      if (expression.type !== `ref` || expression.path.length !== 1)
        throw new Error(`The implicit-endpoint provider requires direct fields`)
      if (expression.path[0] === `rank`) return row.rank
      if (expression.path[0] === `secondary`) return row.secondary
      throw new Error(
        `The implicit-endpoint provider received an unsupported field`,
      )
    }
    const rows = [...backend]
      .sort((a, b) => {
        for (const term of orderBy) {
          const left = read(a, term.expression)
          const right = read(b, term.expression)
          const order = compareValues(left, right)
          if (order !== 0)
            return left == null ||
              right == null ||
              term.compareOptions.direction === `asc`
              ? order
              : -order
        }
        return keyOrder(a.sourceKey, b.sourceKey)
      })
      .slice(0, options.limit)
      .map((row) => ({ ...row }))
    const answer = { limit: options.limit, rows }
    answers.push({
      ...answer,
      phase: backend === authored.before ? `before` : `after`,
      queryKey: context.queryKey,
    })
    if (options.limit === authored.mainLimit) mainKey = context.queryKey
    return answer
  }
  const source = createCollection(
    queryCollectionOptions<Row, typeof queryFn>({
      id,
      queryClient: client,
      queryKey: h.functionKey ? queryKey : [id],
      syncMode: `on-demand`,
      getKey: (row) => row.sourceKey,
      queryFn,
      select: (answer) => {
        const rows =
          answer.limit === authored.mainLimit
            ? [...answer.rows].sort(extractionOrder)
            : answer.rows
        extractions.push({
          limit: answer.limit,
          rows: rows.map((row) => ({ ...row })),
          inputRows: answer.rows.map((row) => ({ ...row })),
        })
        return rows
      },
    }),
  )
  source.on(`loadedSubsets:invalidated`, () => reports++)
  const subscriptions: Array<ReturnType<typeof source.subscribeChanges>> = []
  const perform = async () => {
    source.startSyncImmediate()
    const orderBy: Array<IR.OrderByClause> = [
      {
        expression: new IR.PropRef([`rank`]),
        compareOptions: {
          direction: h.direction,
          nulls: `first`,
          stringSort: `lexical`,
        },
      },
      ...(h.secondaryOrder
        ? [
            {
              expression: new IR.PropRef([`secondary`]),
              compareOptions: {
                direction: `asc` as const,
                nulls: `first` as const,
                stringSort: `lexical` as const,
              },
            },
          ]
        : []),
    ]
    for (const [role, limit] of [
      [`main`, authored.mainLimit],
      [`peer`, authored.peerLimit],
    ] as const) {
      const subscription = source.subscribeChanges(() => {}, {
        includeInitialState: false,
      })
      subscriptions.push(subscription)
      const firstAnswer = answers.length
      let loaded: true | Promise<void> | undefined
      let outcome: Result = { outcome: `fulfilled`, error: null }
      try {
        subscription.requestSnapshot({
          orderBy,
          limit,
          onLoadSubsetResult: (result) => {
            loaded = result
          },
        })
        await loaded
      } catch (error) {
        outcome = { outcome: `rejected`, error: String(error) }
      }
      observe(`${role} acquisition`, {
        ...outcome,
        started: loaded !== undefined,
      })
      if (outcome.outcome === `rejected`) return
      if (loaded === undefined)
        throw new Error(`An implicit-endpoint acquisition did not start`)
      initialReads[role] = answers.slice(firstAnswer)
    }
    if (isCollision(h)) {
      // Acquisition reports cannot pay a later autonomous-refetch obligation.
      // Drain queued acquisition delivery and retain its own public cut.
      await settle()
      const active = client
        .getQueryCache()
        .findAll({ queryKey: [id], type: `active` }).length
      observe(`initial report cut`, reports)
      observe(`initial native Query cut`, { active })
      if (active !== 2)
        throw new Error(
          `The two-page receiving history did not establish two initial active Queries`,
        )
    }
    backend = authored.after
    if (mainKey === undefined)
      throw new Error(`The main demand has no Query key`)
    let outcome: Result = { outcome: `fulfilled`, error: null }
    try {
      await client.refetchQueries(
        { queryKey: mainKey, exact: true },
        { throwOnError: true },
      )
    } catch (error) {
      outcome = { outcome: `rejected`, error: String(error) }
    }
    observe(`exact main refetch`, outcome)
    if (outcome.outcome === `rejected`) return
    await settle()
    const active = client
      .getQueryCache()
      .findAll({ queryKey: [id], type: `active` }).length
    const expectedExtractions = [
      authored.before.slice(0, authored.mainLimit).sort(extractionOrder),
      authored.before.slice(0, authored.peerLimit),
      authored.after.slice(0, authored.mainLimit).sort(extractionOrder),
    ]
    const requestedKeyOrder = requestedOrders.every(
      (terms) =>
        terms?.length === (h.secondaryOrder ? 2 : 1) &&
        terms[0]?.expression.type === `ref` &&
        terms[0].expression.path[0] === `rank` &&
        terms[0].compareOptions.direction === h.direction &&
        (!h.secondaryOrder ||
          (terms[1]?.expression.type === `ref` &&
            terms[1].expression.path[0] === `secondary` &&
            terms[1].compareOptions.direction === `asc`)),
    )
    const legacyReceivedOwnPrefixes =
      active === 2 &&
      functionCalls > 0 === h.functionKey &&
      answers.length === 3 &&
      extractions.length === 3 &&
      requestedKeyOrder &&
      isDeepStrictEqual(
        answers.map((answer) => answer.rows),
        [
          authored.before.slice(0, authored.mainLimit),
          authored.before.slice(0, authored.peerLimit),
          authored.after.slice(0, authored.mainLimit),
        ],
      ) &&
      isDeepStrictEqual(
        extractions.map((answer) => answer.rows),
        expectedExtractions,
      )
    if (isCollision(h)) {
      const matchesPrefix = (answer: ProviderRead, limit: number) =>
        answer.limit === limit &&
        isDeepStrictEqual(answer.rows, authored.before.slice(0, limit))
      const mainRead = initialReads.main?.find((answer) =>
        matchesPrefix(answer, authored.mainLimit),
      )
      const peerRead = initialReads.peer?.find((answer) =>
        matchesPrefix(answer, authored.peerLimit),
      )
      const autonomousMain = answers.find(
        (answer) =>
          answer.phase === `after` &&
          isDeepStrictEqual(answer.queryKey, mainKey) &&
          answer.limit === authored.mainLimit,
      )
      if (
        mainRead === undefined ||
        peerRead === undefined ||
        autonomousMain === undefined
      )
        throw new Error(
          `The native key-membership receiving path did not read each required page`,
        )
      const selectedRequiredAnswers = [
        mainRead,
        peerRead,
        autonomousMain,
      ].every((answer) =>
        extractions.some(
          (extraction) =>
            extraction.limit === answer.limit &&
            isDeepStrictEqual(extraction.inputRows, answer.rows),
        ),
      )
      const truthfulAnswers = answers.every((answer) =>
        isDeepStrictEqual(
          answer.rows,
          (answer.phase === `before` ? authored.before : authored.after).slice(
            0,
            answer.limit,
          ),
        ),
      )
      const truthfulExtractions = extractions.every(
        (extraction) =>
          answers.some(
            (answer) =>
              answer.limit === extraction.limit &&
              isDeepStrictEqual(answer.rows, extraction.inputRows),
          ) &&
          isDeepStrictEqual(
            extraction.rows,
            extraction.limit === authored.mainLimit
              ? [...extraction.inputRows].sort(extractionOrder)
              : extraction.inputRows,
          ),
      )
      const receivedOwnPrefixes =
        functionCalls > 0 === h.functionKey &&
        requestedKeyOrder &&
        selectedRequiredAnswers &&
        truthfulAnswers &&
        truthfulExtractions
      // The positive law permits extra truthful covering reads and repeated
      // select evaluations. It does not require a post-refetch Query count.
      if (!receivedOwnPrefixes)
        throw new Error(
          `The native key-membership receiving path did not establish truthful exact prefixes and extraction`,
        )
      observe(`reach`, historyStateName(h))
      const oldBoundary = mainRead.rows[mainRead.rows.length - 1]!
      const newBoundary = autonomousMain.rows[autonomousMain.rows.length - 1]!
      const peerBoundary = peerRead.rows[peerRead.rows.length - 1]!
      observe(`key membership premise`, {
        receivedOwnPrefixes,
        from: observeKey(collisionKeys(h.keyCollision)[0]),
        to: observeKey(collisionKeys(h.keyCollision)[1]),
        oldMain: mainRead.rows.map(observeRow),
        oldPeer: peerRead.rows.map(observeRow),
        newMain: autonomousMain.rows.map(observeRow),
        sameAuthoredEndpoint:
          compareValues(oldBoundary.rank, newBoundary.rank) === 0 &&
          (!h.secondaryOrder ||
            oldBoundary.secondary === newBoundary.secondary),
        laterPeer: compareRows(oldBoundary, peerBoundary, h) < 0,
        finalActiveQueries: active,
      })
      observe(
        `native prefix reads`,
        answers.map((answer) => ({
          phase: answer.phase,
          limit: answer.limit,
          exactMainQuery: isDeepStrictEqual(answer.queryKey, mainKey),
          rows: answer.rows.map(observeRow),
        })),
      )
      observe(
        `select input and output`,
        extractions.map((extraction) => ({
          limit: extraction.limit,
          inputRows: extraction.inputRows.map(observeRow),
          rows: extraction.rows.map(observeRow),
        })),
      )
      const identity = (key: number | string) => {
        const row = source.get(key)
        return {
          key: observeKey(key),
          has: source.has(key),
          row: row === undefined ? null : observeRow(row),
        }
      }
      const [fromKey, toKey] = collisionKeys(h.keyCollision)
      observe(`source key identity cut`, {
        from: identity(fromKey),
        to: identity(toKey),
      })
    } else if (legacyReceivedOwnPrefixes) observe(`reach`, historyStateName(h))
    observe(`report cut`, reports)
    observe(
      `source cut`,
      [...source.entries()].map(([key, row]) => ({
        ...observeRow(row),
        collectionKey: observeKey(key),
      })),
    )
    observe(`completed`, true)
  }
  let primary: { error: unknown } | undefined
  try {
    await perform()
  } catch (error) {
    primary = { error }
  }
  const failures: Array<unknown> = []
  for (const cleanup of [
    ...subscriptions.map((subscription) => () => subscription.unsubscribe()),
    () => source.cleanup(),
    () => client.clear(),
  ]) {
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
        `Implicit-endpoint history and cleanup failed`,
        { cause: primary.error },
      )
    throw primary.error
  }
  if (failures.length)
    throw new AggregateError(failures, `Implicit-endpoint cleanup failed`)
}

// ## Refinement check
//
// The negative plan keeps its endpoint and gives the peer no later endpoint;
// zero reports and every current main row follow. The key-replacement plan
// instead retains a later peer: a missing current served-prefix row requires
// a report. A whole prefix may report or stay quiet. Source rows can retain
// stale peer-owned rows, so exact source equality is not promised. Every
// completed generated history must also enter its actual receiving route;
// this check does not depend on the input object's construction identity.
function check(
  h: CaseHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof model>,
): Verdict {
  const operations = [
    `main acquisition`,
    `peer acquisition`,
    `exact main refetch`,
  ]
  for (const checkpoint of operations) {
    const result = trace.find((o) => o.checkpoint === checkpoint)?.value as
      Result | undefined
    if (result?.outcome === `rejected`)
      return {
        kind: `violation`,
        law: `ordered demand completion`,
        checkpoint,
        difference: `A complete controlled demand rejected: ${JSON.stringify(result)}`,
      }
  }
  const report = trace.find((o) => o.checkpoint === `report cut`)
  const initialReport = trace.find((o) => o.checkpoint === `initial report cut`)
  if (isCollision(h) && initialReport && initialReport.value !== 0)
    return {
      kind: `violation`,
      law: `acquisition report scope`,
      checkpoint: `initial report cut`,
      difference: `A loadSubset acquisition result reported ${JSON.stringify(initialReport.value)} invalidations`,
    }
  const autonomousReports =
    isCollision(h) &&
    typeof report?.value === `number` &&
    typeof initialReport?.value === `number`
      ? report.value - initialReport.value
      : report?.value
  if (!isCollision(h) && report && report.value !== 0)
    return {
      kind: `violation`,
      law: `ordered report scope`,
      checkpoint: `report cut`,
      difference: `A peer ending no later caused ${JSON.stringify(report.value)} reports for ${historyStateName(h)}`,
    }
  const source = trace.find((o) => o.checkpoint === `source cut`)?.value as
    Array<ObservedSourceRow> | undefined
  if (source) {
    const missingMain = expected.mainPrefix.filter(
      (row) => !source.some((actual) => isDeepStrictEqual(actual, row)),
    )
    if (missingMain.length)
      return {
        kind: `violation`,
        law: `served source prefix`,
        checkpoint: `source cut`,
        difference: `The complete current main prefix lacks ${JSON.stringify(missingMain)}`,
      }
    const missing = expected.prefix.filter(
      (row) => !source.some((actual) => isDeepStrictEqual(actual, row)),
    )
    if (missing.length && (!isCollision(h) || autonomousReports === 0))
      return {
        kind: `violation`,
        law: isCollision(h)
          ? `served prefix whole or reported`
          : `served source prefix`,
        checkpoint: `source cut`,
        difference: `The complete current prefix lacks ${JSON.stringify(missing)}${isCollision(h) ? ` without an invalidation report` : ``}`,
      }
  }
  if (isCollision(h)) {
    const identity = trace.find(
      (o) => o.checkpoint === `source key identity cut`,
    )?.value as
      | {
          to?: { key?: KeyObservation; has?: boolean; row?: ObservedRow | null }
        }
      | undefined
    if (
      identity &&
      (!identity.to?.has ||
        !isDeepStrictEqual(identity.to.key, expected.boundary?.to.sourceKey) ||
        !isDeepStrictEqual(identity.to.row, expected.boundary?.to))
    )
      return {
        kind: `violation`,
        law: `served source key identity`,
        checkpoint: `source key identity cut`,
        difference: `The current main boundary is not installed under its public Collection key`,
      }
    const premise = trace.find((o) => o.checkpoint === `key membership premise`)
      ?.value as
      { sameAuthoredEndpoint?: boolean; laterPeer?: boolean } | undefined
    if (premise && (!premise.sameAuthoredEndpoint || !premise.laterPeer))
      return {
        kind: `violation`,
        law: `key membership receiving premise`,
        checkpoint: `key membership premise`,
        difference: `The controlled refetch did not preserve its main endpoint before a later peer`,
      }
  }
  if (!trace.some((o) => o.checkpoint === `completed` && o.value === true))
    return { kind: `pass` }
  for (const checkpoint of [
    `total row order`,
    ...operations,
    `report cut`,
    `source cut`,
    ...(isCollision(h)
      ? [
          `initial report cut`,
          `initial native Query cut`,
          `key membership premise`,
          `native prefix reads`,
          `select input and output`,
          `source key identity cut`,
        ]
      : []),
  ]) {
    const observation = trace.find((o) => o.checkpoint === checkpoint)
    const result = observation?.value as Result | undefined
    if (
      !observation ||
      (checkpoint === `total row order` && observation.value !== true) ||
      (operations.includes(checkpoint) &&
        (result?.outcome !== `fulfilled` ||
          (checkpoint.endsWith(` acquisition`) && result.started !== true)))
    )
      return {
        kind: `violation`,
        law: `implicit endpoint observation completeness`,
        checkpoint,
        difference: `A completed history omitted successful ${checkpoint}`,
      }
  }
  if (
    !trace.some(
      (o) => o.checkpoint === `reach` && o.value === historyStateName(h),
    )
  )
    return {
      kind: `violation`,
      law: `constructed reach`,
      checkpoint: `report cut`,
      difference: `The generated history missed ${historyStateName(h)}`,
    }
  return { kind: `pass` }
}

export function registerRefetchImplicitEndpointOracle(): void {
  oracleProperty({
    id: `query-db.refetch-implicit-endpoint`,
    law: {
      statement: `An autonomous main-prefix refetch that keeps its full endpoint must not report an invalidation for a peer whose full endpoint is no later, regardless of select extraction order, under homogeneous on-demand sort columns plus nullish values.`,
      authority: `Primary refetch ordered-prefix negative report law and refetch-read-scope-oracle.ts; Query Collection guide, Handling Wrapped Query Responses and Server pagination with live queries; ARCHITECTURE.md, stable source-key total ordering; docs/contributing/oracle-reviews/2026-11-30-ordered-pagination-contract.md, homogeneous on-demand sort columns.`,
      limits: `Direct real Query/Collection subscriptions; complete deterministic providers; homogeneous numeric or lexical-string ranks plus nullish values, or all-nullish ranks; optional numeric secondary term; stable source-key ordering; zero to two nullish prefix rows; one deletion before an unchanged endpoint and one exact main refetch; three extraction shapes and static/function Query keys. No mixed non-nullish sort kinds, framework, external backend, failure, or intermediate-publication claim.`,
    },
    owns: [
      `src/query.ts#queryCollectionOptions`,
      `src/query-sync.ts`,
      `src/query-extensions.ts`,
    ],
    histories: {
      arbitrary: history,
      runs: 40,
      fixedSeeds: [20261125],
      states: routes.map(stateName),
      constructed: routes.map((route) => ({
        name: stateName(route),
        enters: [stateName(route)],
        build: (base: History): History => ({ ...base, ...route }),
      })),
      fixed: [
        {
          name: `homogeneous leading ties with an exhausted equal-end peer`,
          history: {
            direction: `asc`,
            permutation: `separated ties`,
            peer: `equal endpoint`,
            keyKind: `number`,
            secondaryOrder: false,
            valueKind: `number`,
            functionKey: false,
            digit: 2,
            firstKey: 0,
            keyStep: 1,
            payloadId: 2,
            stablePrefix: 0,
          },
        },
        {
          name: `reversed homogeneous leading ties with an earlier peer`,
          history: {
            direction: `asc`,
            permutation: `reverse`,
            peer: `earlier endpoint`,
            keyKind: `number`,
            secondaryOrder: false,
            valueKind: `number`,
            functionKey: false,
            digit: 2,
            firstKey: 0,
            keyStep: 1,
            payloadId: 2,
            stablePrefix: 0,
          },
        },
      ],
    },
    model,
    driver: drive,
    check,
    calibrations: [
      {
        name: `rejects a report for an earlier or equal endpoint`,
        history: { constructed: stateName(routes[0]!) },
        law: `ordered report scope`,
        corrupt: (trace) =>
          trace.map((o) =>
            o.checkpoint === `report cut` ? { ...o, value: 1 } : o,
          ),
      },
      {
        name: `rejects a missing current main-prefix row`,
        history: { constructed: stateName(routes[0]!) },
        law: `served source prefix`,
        corrupt: (trace) =>
          trace.map((o) =>
            o.checkpoint === `source cut` ? { ...o, value: [] } : o,
          ),
      },
      {
        name: `rejects a generated history without its actual peer and extraction`,
        history: { constructed: stateName(routes[0]!) },
        law: `constructed reach`,
        corrupt: (trace) => trace.filter((o) => o.checkpoint !== `reach`),
      },
    ],
    timeout: 120_000,
  })
  oracleProperty({
    id: `query-db.refetch-key-membership`,
    law: {
      statement: `After an autonomous ordered main-page key replacement before a retained later peer, the adapter applies its complete main page and keeps the served source prefix whole or reports invalidation, preserving distinct string and number Collection keys.`,
      authority: `LoadSubsetFn whole-served-prefix-or-invalidateLoadedSubsets obligation and SyncConfig.invalidateLoadedSubsets prohibition for results answering loadSubset in packages/db/src/types.ts; primary refetch ordered-prefix oracle; public getKey string|number domain; homogeneous on-demand sort-column contract decision 2026-11-30.`,
      limits: `Direct real Query/Collection subscriptions, honest complete finite prefixes, NaN/infinity and mixed string/number key replacements, homogeneous numeric/lexical ranks, optional secondary term, one exact main refetch and retained later prefix. No provider/framework, failure, intermediate publication, signed-zero distinction or mandatory report when the current prefix is already whole.`,
    },
    owns: [
      `src/query.ts#queryCollectionOptions`,
      `src/query-sync.ts`,
      `src/query-extensions.ts`,
    ],
    histories: {
      arbitrary: collisionHistory,
      runs: 24,
      fixedSeeds: [20261205],
      states: collisionRoutes.map(collisionStateName),
      constructed: collisionRoutes.map((route) => ({
        name: collisionStateName(route),
        enters: [collisionStateName(route)],
        build: (base: CollisionHistory): CollisionHistory => ({
          ...base,
          ...route,
          stablePrefix: 2,
        }),
      })),
      fixed: [
        {
          name: `a nonfinite boundary key changes before an unseen row and a retained later page`,
          history: {
            direction: `asc`,
            permutation: `ordered`,
            secondaryOrder: false,
            valueKind: `number`,
            functionKey: false,
            digit: 2,
            firstKey: 0,
            keyStep: 1,
            payloadId: 2,
            stablePrefix: 0,
            keyCollision: `NaN to positive infinity`,
            moveGap: true,
          },
        },
      ],
    },
    model,
    driver: drive,
    check,
    calibrations: [
      {
        name: `rejects a missing invalidation while the later source prefix has a hole`,
        history: {
          constructed: collisionStateName(
            collisionRoutes.find(
              (route) =>
                route.keyCollision === `number two to string two` &&
                route.moveGap,
            )!,
          ),
        },
        law: `served prefix whole or reported`,
        corrupt: (trace) => {
          const main = (
            trace.find((o) => o.checkpoint === `key membership premise`)
              ?.value as { newMain?: Array<ObservedRow> } | undefined
          )?.newMain
          if (!main)
            throw new Error(
              `The calibration requires a recorded complete current main page`,
            )
          return trace.map((o) =>
            o.checkpoint === `report cut`
              ? { ...o, value: 0 }
              : o.checkpoint === `source cut`
                ? {
                    ...o,
                    value: (o.value as Array<ObservedSourceRow>).filter((row) =>
                      main.some((mainRow) =>
                        isDeepStrictEqual(row.sourceKey, mainRow.sourceKey),
                      ),
                    ),
                  }
                : o,
          )
        },
      },
      {
        name: `rejects a current payload row installed under another Collection key`,
        history: {
          constructed: collisionStateName(
            collisionRoutes.find(
              (route) =>
                route.keyCollision === `number two to string two` &&
                route.moveGap,
            )!,
          ),
        },
        law: `served source prefix`,
        corrupt: (trace) => {
          const main = (
            trace.find((o) => o.checkpoint === `key membership premise`)
              ?.value as { newMain?: Array<ObservedRow> } | undefined
          )?.newMain
          const boundary = main?.[main.length - 1]
          if (!boundary)
            throw new Error(
              `The key calibration requires the current main boundary`,
            )
          return trace.map((o) =>
            o.checkpoint === `source cut`
              ? {
                  ...o,
                  value: (o.value as Array<ObservedSourceRow>).map((row) =>
                    isDeepStrictEqual(row.collectionKey, boundary.sourceKey)
                      ? {
                          ...row,
                          collectionKey: {
                            kind: `string`,
                            value: `wrong Collection key`,
                          },
                        }
                      : row,
                  ),
                }
              : o,
          )
        },
      },
      {
        name: `rejects an acquisition report used to pay autonomous coverage`,
        history: {
          constructed: collisionStateName(
            collisionRoutes.find(
              (route) =>
                route.keyCollision === `number two to string two` &&
                route.moveGap,
            )!,
          ),
        },
        law: `acquisition report scope`,
        corrupt: (trace) =>
          trace.map((o) =>
            o.checkpoint === `initial report cut`
              ? { ...o, value: 1 }
              : o.checkpoint === `report cut`
                ? { ...o, value: 1 }
                : o,
          ),
      },
      ...collisionRoutes.map((route) => ({
        name: `rejects missing ${collisionStateName(route)}`,
        history: { constructed: collisionStateName(route) },
        law: `constructed reach`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter((o) => o.checkpoint !== `reach`),
      })),
    ],
    timeout: 120_000,
  })
}
