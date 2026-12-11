/**
 * An adapter that autonomously refetches ordered pages must keep every served
 * prefix whole or report its invalidation once its writes are accepted
 * (LoadSubsetFn, packages/db/src/types.ts; 2026-11-30 contract decision). This law permits either outcome.
 * It does not require a particular internal endpoint representative or a
 * report when the prefix is already whole.
 *
 * ```ts
 * subscription.requestSnapshot({ orderBy, limit: 2 }) // → the complete requested prefix
 * queryClient.refetchQueries({ queryKey, exact: true }) // → whole served prefixes or an invalidation
 * ```
 *
 * Each ordered column keeps one non-nullish value kind across its old and new
 * values (2026-11-30 ordered-pagination contract decision). String histories
 * move a lexical endpoint earlier. Numeric histories keep the leading value
 * and move a numeric secondary term earlier. Both changes can leave a current
 * row between separately refetched pages. Sibling-prefix histories retain
 * distinct requested ID endpoints inside one numeric or string leading tie.
 * The smaller prefix changes membership while its peer keeps its earlier rows.
 *
 * A public subscription retains a complete prefix of two rows and a complete
 * cursor continuation of one row. The query function orders before pagination;
 * the documented select boundary may reverse its extracted row array. Both
 * exact Queries refetch. Sibling topologies instead retain prefixes of two and
 * three rows through separate subscriptions, then refetch only the smaller
 * prefix after one or two insertions replace its head. At the applied
 * checkpoint, the independent model's current prefix must be present with
 * current values, or a loadedSubsets:invalidated event must have reported its
 * loss. There is no live-query loader to supply a repair for the adapter.
 * Controlled complete answers, lexical strings, numeric IDs and two finite
 * demands bound this judgment. It defines no global mixed-kind precedence,
 * comparator identity law, real-provider conformance, or framework window law.
 */
import fc from 'fast-check'
import { BasicIndex, IR, createCollection } from '@tanstack/db'
import { QueryClient } from '@tanstack/query-core'
import { oracleProperty } from '../../db/tests/oracle-config.js'
import { queryCollectionOptions } from '../src/query'
import { settle } from './refetch-ordered-prefix-support'
import type { LoadSubsetOptions } from '@tanstack/db'
import type { QueryKey } from '@tanstack/query-core'
import type { Observation, Verdict } from '../../db/tests/oracle-config.js'

type Row = { id: number; rank: number | string; secondary?: number }
type Transition = `text prefix` | `numeric endpoint`
type Topology =
  `cursor continuation` | `string sibling prefixes` | `numeric sibling prefixes`
type History = {
  topology: Topology
  transition: Transition
  digit: number
  newFirst: number
  oldSecondary: number
  newSecondary: number
  firstId: number
  idStep: number
  reverseTie: boolean
  reverseAnswer: boolean
  functionKey: boolean
  moveGap: boolean
}
type Request = Pick<
  LoadSubsetOptions,
  `where` | `orderBy` | `limit` | `offset` | `cursor`
>
type Answer = {
  continuation: boolean
  limit: number
  phase: `before` | `after`
  request: Request
  rows: Array<Row>
}
type Result = { outcome: `fulfilled` | `rejected`; error: string | null }
type Cut = { rows: Array<Row>; reports: number }

// The grammar constructs homogeneous lexical or numeric columns. The string
// transition moves the entire leading endpoint earlier; the numeric transition
// keeps its leading comparison class and moves only its secondary term. The
// latter distinguishes a full authored tuple from a leading-only endpoint.
// Sibling prefixes keep their larger Query unchanged. One insertion keeps the
// current prefix whole; two put an unseen row before the retained peer's end.
// Both extraction orientations and Query key forms use the same judgment.
const history = fc.record({
  topology: fc.constantFrom<Topology>(
    `cursor continuation`,
    `string sibling prefixes`,
    `numeric sibling prefixes`,
  ),
  transition: fc.constantFrom<Transition>(`text prefix`, `numeric endpoint`),
  digit: fc.integer({ min: 2, max: 6 }),
  newFirst: fc.integer({ min: 10, max: 18 }),
  oldSecondary: fc.integer({ min: 10, max: 30 }),
  newSecondary: fc.integer({ min: 1, max: 9 }),
  firstId: fc.integer({ min: -30, max: 30 }),
  idStep: fc.integer({ min: 1, max: 5 }),
  reverseTie: fc.boolean(),
  reverseAnswer: fc.boolean(),
  functionKey: fc.boolean(),
  moveGap: fc.boolean(),
})

function plan(h: History) {
  if (h.topology !== `cursor continuation`) {
    const idAt = (position: number) =>
      h.firstId + (h.reverseTie ? 5 - position : position) * h.idStep
    const numeric = h.topology === `numeric sibling prefixes`
    const peer: Row = {
      id: idAt(4),
      rank: numeric ? h.digit : String(h.digit),
    }
    const tail: Row = {
      id: idAt(5),
      rank: numeric ? h.digit + 1 : String(h.digit + 1),
    }
    return {
      before: [
        { id: idAt(0), rank: numeric ? h.digit - 1 : String(h.digit - 1) },
        { id: idAt(1), rank: numeric ? h.digit : String(h.digit) },
        peer,
        tail,
      ],
      after: [
        { id: idAt(1), rank: numeric ? h.digit : String(h.digit) },
        { id: idAt(2), rank: numeric ? h.digit : String(h.digit) },
        ...(h.moveGap
          ? [{ id: idAt(3), rank: numeric ? h.digit : String(h.digit) }]
          : []),
        peer,
        tail,
      ],
    }
  }
  const lowId = h.firstId
  const highId = h.firstId + h.idStep
  const firstTieId = h.reverseTie ? highId : lowId
  const secondTieId = h.reverseTie ? lowId : highId
  const gapId = h.firstId + 2 * h.idStep
  const tailId = h.firstId + 3 * h.idStep
  const text = h.transition === `text prefix`
  const value = (number: number): Row[`rank`] =>
    text ? String(number) : number
  // These ordinal arrays state the current prefix independently of the
  // production comparator or endpoint fold. All versions keep the same kind.
  const before: Array<Row> = [
    { id: firstTieId, rank: value(h.digit) },
    { id: secondTieId, rank: value(h.digit) },
    { id: gapId, rank: value(h.digit + 1) },
    { id: tailId, rank: value(h.digit + 2) },
  ]
  const after: Array<Row> = [
    { id: firstTieId, rank: value(h.newFirst) },
    { id: secondTieId, rank: value(h.newFirst) },
    { id: gapId, rank: value(h.moveGap ? h.newFirst + 1 : h.digit + 1) },
    { id: tailId, rank: value(h.digit + 2) },
  ]
  if (h.transition === `text prefix`) return { before, after }
  return {
    before: before.map((row, i) => ({
      ...row,
      secondary: i * h.oldSecondary,
    })),
    after: [
      { id: firstTieId, rank: h.digit, secondary: 0 },
      { id: secondTieId, rank: h.digit, secondary: h.newSecondary },
      {
        id: gapId,
        rank: h.moveGap ? h.digit : h.digit + 1,
        secondary: 2 * h.oldSecondary,
      },
      {
        id: tailId,
        rank: h.digit + 2,
        secondary: 3 * h.oldSecondary,
      },
    ],
  }
}

// Check the provider's total-row-order premise separately from the model.
// Native primitive relations specify each homogeneous lexical or numeric
// domain. The model's authored order does not call production comparison.
function compareRows(a: Row, b: Row, reverseTie: boolean): number {
  const leading = a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0
  return (
    leading ||
    (a.secondary ?? 0) - (b.secondary ?? 0) ||
    (reverseTie ? b.id - a.id : a.id - b.id)
  )
}

function totalRowOrder(h: History): boolean {
  const authored = plan(h)
  const rows = [...authored.before, ...authored.after]
  for (const a of rows) {
    if (compareRows(a, a, h.reverseTie) !== 0) return false
    for (const b of rows) {
      if (
        Math.sign(compareRows(a, b, h.reverseTie)) !==
        -Math.sign(compareRows(b, a, h.reverseTie))
      )
        return false
      for (const c of rows)
        if (
          compareRows(a, b, h.reverseTie) <= 0 &&
          compareRows(b, c, h.reverseTie) <= 0 &&
          compareRows(a, c, h.reverseTie) > 0
        )
          return false
    }
  }
  return [authored.before, authored.after].every((ordered) =>
    ordered.every(
      (row, i) =>
        i === 0 || compareRows(ordered[i - 1]!, row, h.reverseTie) < 0,
    ),
  )
}

// This controlled provider interprets the actual leading cursor expression.
// It supports only the expression language this public snapshot path issues;
// an unexpected expression rejects instead of silently changing its scope.
function evaluateCursor(expression: IR.BasicExpression, row: Row): unknown {
  if (expression.type === `val`) return expression.value
  if (expression.type === `ref`) {
    if (expression.path.length !== 1 || expression.path[0] !== `rank`)
      throw new Error(`Endpoint provider received an unsupported reference`)
    return row.rank
  }
  const args = expression.args.map((arg) => evaluateCursor(arg, row))
  switch (expression.name) {
    case `or`:
      return args.some(Boolean)
    case `isNull`:
      return args[0] === null
    case `isUndefined`:
      return args[0] === undefined
    case `gt`: {
      const [left, right] = args
      if (
        (typeof left !== `number` && typeof left !== `string`) ||
        (typeof right !== `number` && typeof right !== `string`)
      )
        throw new Error(`Endpoint provider requires primitive cursor operands`)
      return left > right
    }
    default:
      throw new Error(`Unsupported endpoint cursor: ${expression.name}`)
  }
}

// The controlled provider must interpret actual request data. Authored arrays
// supply source state, not an answer pre-sorted for a presumed request. This
// small interpreter supports this grammar's direct scalar fields and lexical
// comparison options; unsupported expressions/options reject explicitly.
function requestedRows(rows: ReadonlyArray<Row>, request: Request): Array<Row> {
  if (
    !request.orderBy?.length ||
    request.limit === undefined ||
    !Number.isSafeInteger(request.limit) ||
    request.limit < 0 ||
    !Number.isSafeInteger(request.offset ?? 0) ||
    (request.offset ?? 0) < 0
  )
    throw new Error(
      `Endpoint provider requires finite nonnegative request bounds`,
    )
  const read = (row: Row, expression: IR.BasicExpression) => {
    if (expression.type !== `ref` || expression.path.length !== 1)
      throw new Error(`Endpoint provider requires direct order fields`)
    switch (expression.path[0]) {
      case `rank`:
        return row.rank
      case `secondary`:
        return row.secondary
      case `id`:
        return row.id
      default:
        throw new Error(`Unsupported endpoint order field`)
    }
  }
  const ordered = rows
    .filter(
      (row) =>
        (request.where === undefined ||
          evaluateCursor(request.where, row) === true) &&
        (request.cursor === undefined ||
          evaluateCursor(request.cursor.whereFrom, row) === true),
    )
    .sort((a, b) => {
      for (const { expression, compareOptions } of request.orderBy!) {
        if (compareOptions.stringSort !== `lexical`)
          throw new Error(
            `Endpoint provider requires lexical comparison options`,
          )
        const left = read(a, expression)
        const right = read(b, expression)
        if (left == null || right == null) {
          if (left == null && right == null) continue
          return (
            (left == null ? -1 : 1) *
            (compareOptions.nulls === `first` ? 1 : -1)
          )
        }
        const compared = left < right ? -1 : left > right ? 1 : 0
        if (compared)
          return compareOptions.direction === `desc` ? -compared : compared
      }
      return a.id - b.id
    })
  // Cursor and offset are alternate continuation encodings.
  const offset = request.cursor ? 0 : (request.offset ?? 0)
  return ordered
    .slice(offset, offset + request.limit)
    .map((row) => ({ ...row }))
}
function plannedOrder(h: History): Array<IR.OrderByClause> {
  const term = (
    field: string,
    direction: `asc` | `desc`,
  ): IR.OrderByClause => ({
    expression: new IR.PropRef([field]),
    compareOptions: { direction, nulls: `last`, stringSort: `lexical` },
  })
  return [
    term(`rank`, `asc`),
    ...(h.topology === `cursor continuation` &&
    h.transition === `numeric endpoint`
      ? [term(`secondary`, `asc`)]
      : []),
    term(`id`, h.reverseTie ? `desc` : `asc`),
  ]
}

const routes = [
  ...([`text prefix`, `numeric endpoint`] as const).flatMap((transition) =>
    [false, true].flatMap((functionKey) =>
      [false, true].flatMap((reverseTie) =>
        [false, true].flatMap((moveGap) =>
          [false, true].map((reverseAnswer) => ({
            topology: `cursor continuation` as const,
            transition,
            functionKey,
            reverseTie,
            moveGap,
            reverseAnswer,
          })),
        ),
      ),
    ),
  ),
  ...([`string sibling prefixes`, `numeric sibling prefixes`] as const).flatMap(
    (topology) =>
      [false, true].flatMap((functionKey) =>
        [false, true].flatMap((moveGap) =>
          [false, true].map((reverseAnswer) => ({
            topology,
            transition: `text prefix` as const,
            functionKey,
            reverseTie: false,
            moveGap,
            reverseAnswer,
          })),
        ),
      ),
  ),
]
const stateName = (
  h: Pick<
    History,
    | `topology`
    | `transition`
    | `functionKey`
    | `reverseTie`
    | `moveGap`
    | `reverseAnswer`
  >,
) =>
  h.topology === `cursor continuation`
    ? `${h.functionKey ? `function` : `static`} key, ${h.reverseTie ? `descending` : `ascending`} ID tie, ${h.moveGap ? `cursor gap` : `whole prefix`}${h.transition === `numeric endpoint` ? `, numeric endpoint after secondary move` : ``}${h.reverseAnswer ? `, reversed extraction` : ``}`
    : `${h.topology}, ${h.functionKey ? `function` : `static`} key, ${h.reverseAnswer ? `reversed` : `ordered`} extraction, ${h.moveGap ? `cursor gap` : `whole prefix`}`
let sequence = 0

async function drive(
  h: History,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const authored = plan(h)
  const premise = totalRowOrder(h)
  observe(`total row order`, premise)
  if (!premise) return
  let backend = authored.before
  const id = `refetch-endpoint-domain-${sequence++}`
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
    },
  })
  let functionCalls = 0
  let reports = 0
  const answers: Array<Answer> = []
  const extractions: Array<Array<Row>> = []
  const keys = new Map<number, QueryKey>()
  const queryKey = (options: LoadSubsetOptions): QueryKey => {
    functionCalls++
    const { where, orderBy, limit, offset, cursor } = options
    return Object.values({ where, orderBy, limit, offset, cursor }).every(
      (value) => value === undefined,
    )
      ? [id]
      : [id, JSON.stringify({ where, orderBy, limit, offset, cursor })]
  }
  const collection = createCollection(
    queryCollectionOptions<Row>({
      id,
      queryClient: client,
      queryKey: h.functionKey ? queryKey : [id],
      syncMode: `on-demand`,
      getKey: (row) => row.id,
      queryFn: (context) => {
        const storedOptions: unknown = context.meta?.loadSubsetOptions
        const options = storedOptions as LoadSubsetOptions | undefined
        if (
          !options?.orderBy?.length ||
          options.where !== undefined ||
          (options.limit !== 1 && options.limit !== 2 && options.limit !== 3)
        )
          throw new Error(
            `Endpoint provider requires its finite ordered demand`,
          )
        const cursor = options.cursor?.whereFrom
        const request: Request = {
          where: options.where,
          orderBy: options.orderBy,
          limit: options.limit,
          offset: options.offset,
          cursor: options.cursor,
        }
        const rows = requestedRows(backend, request)
        answers.push({
          continuation: cursor !== undefined,
          limit: options.limit,
          phase: backend === authored.before ? `before` : `after`,
          // Observation data is a plain input snapshot. The provider above
          // interprets the original native IR; this copy never enters core.
          request: structuredClone(request),
          rows,
        })
        keys.set(options.limit, context.queryKey)
        return rows
      },
      select: (rows: Array<Row>) => {
        const selected = h.reverseAnswer ? rows.slice().reverse() : rows
        extractions.push(selected.map((row) => ({ ...row })))
        return selected
      },
    }),
  )
  collection.on(`loadedSubsets:invalidated`, () => reports++)
  const subscription = collection.subscribeChanges(() => {}, {
    includeInitialState: false,
  })
  const sibling = h.topology !== `cursor continuation`
  const peerSubscription = sibling
    ? collection.subscribeChanges(() => {}, { includeInitialState: false })
    : subscription
  const perform = async () => {
    collection.startSyncImmediate()
    const index = collection.createIndex((row) => row.rank, {
      indexType: BasicIndex,
      options: {
        compareOptions: {
          direction: `asc`,
          stringSort: `lexical`,
          nulls: `last`,
        },
      },
    })
    subscription.setOrderByIndex(index)
    const orderBy: Array<IR.OrderByClause> = [
      {
        expression: new IR.PropRef([`rank`]),
        compareOptions: {
          direction: `asc`,
          nulls: `last`,
          stringSort: `lexical`,
        },
      },
      ...(h.topology === `cursor continuation` &&
      h.transition === `numeric endpoint`
        ? [
            {
              expression: new IR.PropRef([`secondary`]),
              compareOptions: {
                direction: `asc` as const,
                nulls: `last` as const,
                stringSort: `lexical` as const,
              },
            },
          ]
        : []),
      {
        expression: new IR.PropRef([`id`]),
        compareOptions: {
          direction: h.reverseTie ? `desc` : `asc`,
          nulls: `last`,
          stringSort: `lexical`,
        },
      },
    ]
    for (const continuation of [false, true]) {
      let loaded: true | Promise<void> | undefined
      let outcome: Result = { outcome: `fulfilled`, error: null }
      try {
        if (continuation && sibling)
          peerSubscription.requestSnapshot({
            orderBy,
            limit: 3,
            onLoadSubsetResult: (result) => (loaded = result),
          })
        else if (continuation)
          subscription.requestLimitedSnapshot({
            orderBy,
            limit: 1,
            minValues: [
              h.transition === `text prefix` ? String(h.digit) : h.digit,
            ],
            offset: 2,
            onLoadSubsetResult: (result) => (loaded = result),
          })
        else
          subscription.requestSnapshot({
            orderBy,
            limit: 2,
            onLoadSubsetResult: (result) => (loaded = result),
          })
        await loaded
      } catch (error) {
        outcome = { outcome: `rejected`, error: String(error) }
      }
      observe(
        continuation
          ? sibling
            ? `peer prefix acquisition`
            : `continuation acquisition`
          : `prefix acquisition`,
        {
          ...outcome,
          started: loaded !== undefined,
        },
      )
      if (outcome.outcome === `rejected`) return
      if (loaded === undefined)
        throw new Error(`Endpoint demand supplied no load result`)
    }
    backend = authored.after
    for (const continuation of sibling ? [false] : [false, true]) {
      const key = keys.get(continuation ? 1 : 2)
      if (!key) throw new Error(`Endpoint demand supplied no Query key`)
      let outcome: Result = { outcome: `fulfilled`, error: null }
      try {
        await client.refetchQueries(
          { queryKey: key, exact: true },
          { throwOnError: true },
        )
      } catch (error) {
        outcome = { outcome: `rejected`, error: String(error) }
      }
      observe(continuation ? `continuation refetch` : `prefix refetch`, outcome)
      if (outcome.outcome === `rejected`) return
    }
    await settle()
    observe(`answers`, answers)
    observe(`extractions`, extractions)
    const sameRows = (actual: Array<Row> | undefined, expected: Array<Row>) =>
      JSON.stringify(actual) === JSON.stringify(expected)
    const active = client
      .getQueryCache()
      .findAll({ queryKey: [id], type: `active` }).length
    if (
      active === 2 &&
      functionCalls > 0 === h.functionKey &&
      answers.length === (sibling ? 3 : 4) &&
      [authored.before, authored.after].every((ordered) =>
        extractions.some((rows) =>
          sameRows(
            rows,
            h.reverseAnswer
              ? ordered.slice(0, 2).reverse()
              : ordered.slice(0, 2),
          ),
        ),
      ) &&
      sameRows(answers[0]?.rows, authored.before.slice(0, 2)) &&
      sameRows(
        answers[1]?.rows,
        sibling ? authored.before.slice(0, 3) : authored.before.slice(2, 3),
      ) &&
      sameRows(answers[2]?.rows, authored.after.slice(0, 2)) &&
      (sibling ||
        sameRows(
          answers[3]?.rows,
          authored.after.slice(h.moveGap ? 3 : 2, h.moveGap ? 4 : 3),
        ))
    )
      observe(`reach`, stateName(h))
    observe(`applied refetch cut`, {
      rows: collection.map(({ id: rowId, rank, secondary }) =>
        secondary === undefined
          ? { id: rowId, rank }
          : { id: rowId, rank, secondary },
      ),
      reports,
    } satisfies Cut)
    observe(`completed`, true)
  }
  let primary: unknown
  let caught = false
  try {
    await perform()
  } catch (error) {
    caught = true
    primary = error
  }
  const failures: Array<unknown> = []
  for (const cleanup of [
    () => subscription.unsubscribe(),
    () => {
      if (peerSubscription !== subscription) peerSubscription.unsubscribe()
    },
    () => collection.cleanup(),
    () => client.clear(),
  ])
    try {
      await cleanup()
    } catch (error) {
      failures.push(error)
    }
  if (caught) {
    if (failures.length)
      throw new AggregateError(
        [primary, ...failures],
        `Endpoint-domain history and cleanup failed`,
        { cause: primary },
      )
    throw primary
  }
  if (failures.length)
    throw new AggregateError(failures, `Endpoint-domain cleanup failed`)
}

function check(
  h: History,
  trace: ReadonlyArray<Observation>,
  expected: { prefix: Array<Row> },
): Verdict {
  const premise = trace.find((o) => o.checkpoint === `total row order`)
  if (premise && premise.value !== true)
    return {
      kind: `violation`,
      law: `deterministic total row order premise`,
      checkpoint: `total row order`,
      difference: `The history failed its independent total-row-order check`,
    }
  const answers = trace.find((o) => o.checkpoint === `answers`)?.value as
    Array<Answer> | undefined
  for (const answer of answers ?? []) {
    const input = plan(h)[answer.phase]
    let expectedRows: Array<Row>
    try {
      expectedRows = requestedRows(input, answer.request)
    } catch (error) {
      return {
        kind: `violation`,
        law: `provider request fulfillment`,
        checkpoint: `answers`,
        difference: `The recorded provider request is unsupported: ${String(error)}`,
      }
    }
    if (JSON.stringify(answer.rows) !== JSON.stringify(expectedRows))
      return {
        kind: `violation`,
        law: `provider request fulfillment`,
        checkpoint: `answers`,
        difference: `Provider rows do not fulfill their actual request: ${JSON.stringify(answer)}`,
      }
    const orderMeaning = (terms: Request[`orderBy`]) =>
      terms?.map(({ expression, compareOptions }) => [
        expression.type === `ref` ? expression.path : null,
        compareOptions.direction,
        compareOptions.nulls,
        compareOptions.stringSort,
      ])
    if (
      JSON.stringify(orderMeaning(answer.request.orderBy)) !==
        JSON.stringify(orderMeaning(plannedOrder(h))) ||
      answer.request.where !== undefined ||
      answer.request.limit !== answer.limit ||
      Boolean(answer.request.cursor) !== answer.continuation ||
      (!answer.continuation && (answer.request.offset ?? 0) !== 0)
    )
      return {
        kind: `violation`,
        law: `endpoint request premise`,
        checkpoint: `answers`,
        difference: `The actual request escaped this history's authored order or continuation: ${JSON.stringify(answer.request)}`,
      }
  }
  const operations =
    h.topology === `cursor continuation`
      ? [
          `prefix acquisition`,
          `continuation acquisition`,
          `prefix refetch`,
          `continuation refetch`,
        ]
      : [`prefix acquisition`, `peer prefix acquisition`, `prefix refetch`]
  for (const checkpoint of operations) {
    const result = trace.find((o) => o.checkpoint === checkpoint)?.value as
      (Result & { started?: boolean }) | undefined
    if (result?.outcome === `rejected`)
      return {
        kind: `violation`,
        law: `ordered demand completion`,
        checkpoint,
        difference: `Expected a complete successful demand; observed ${JSON.stringify(result)}`,
      }
  }
  const observed = trace.find((o) => o.checkpoint === `applied refetch cut`)
    ?.value as Cut | undefined
  if (observed) {
    const missing = expected.prefix.filter(
      (row) =>
        !observed.rows.some(
          (actual) =>
            actual.id === row.id &&
            actual.rank === row.rank &&
            actual.secondary === row.secondary,
        ),
    )
    if (missing.length > 0 && observed.reports === 0)
      return {
        kind: `violation`,
        law: `served prefix whole or reported`,
        checkpoint: `applied refetch cut`,
        difference: `The served prefix lost ${JSON.stringify(missing)} without an invalidation report; observed ${JSON.stringify(observed)}`,
      }
  }
  if (!trace.some((o) => o.checkpoint === `completed` && o.value === true))
    return { kind: `pass` }
  for (const checkpoint of [
    `total row order`,
    ...operations,
    `answers`,
    `applied refetch cut`,
  ])
    if (
      !trace.some((o) => o.checkpoint === checkpoint) ||
      (operations.includes(checkpoint) &&
        (
          trace.find((o) => o.checkpoint === checkpoint)?.value as
            Result | undefined
        )?.outcome !== `fulfilled`) ||
      (checkpoint.endsWith(` acquisition`) &&
        (
          trace.find((o) => o.checkpoint === checkpoint)?.value as
            (Result & { started?: boolean }) | undefined
        )?.started !== true)
    )
      return {
        kind: `violation`,
        law: `endpoint observation completeness`,
        checkpoint,
        difference: `A completed history omitted ${checkpoint}`,
      }
  return trace.some((o) => o.checkpoint === `reach` && o.value === stateName(h))
    ? { kind: `pass` }
    : {
        kind: `violation`,
        law: `constructed reach`,
        checkpoint: `applied refetch cut`,
        difference: `The generated history missed ${stateName(h)}`,
      }
}

export function registerRefetchEndpointDomainOracle(): void {
  oracleProperty({
    id: `query-db.refetch-endpoint-domain`,
    law: {
      statement: `For every autonomous refetch of complete ordered pages, the adapter keeps the served source prefix whole with current values or reports its invalidation after its establishing writes are accepted.`,
      authority: `LoadSubsetFn and LoadSubsetOptions in packages/db/src/types.ts; Query Collection guide, Server pagination with live queries and Backend contract; primary refetch ordered-prefix oracle's existing prefix law; docs/contributing/oracle-reviews/2026-11-30-ordered-pagination-contract.md, homogeneous on-demand sort columns.`,
      limits: `Controlled direct subscriptions; a prefix two plus cursor continuation one refetched together, or sibling prefixes two and three with only the smaller Query refetched. Homogeneous lexical-string or numeric leading ties use digits 2 to 6, new lexical values 10 to 18, an optional ascending secondary term changing from 10..30 to 1..9, and a unique numeric ID tie-breaker. Both select extraction orientations and Query key forms are constructed. The applied cut checks required current-prefix inclusion or a report, not exact source equality, repair completion, real-provider conformance, arbitrary mixed-kind comparison, persistence, or framework windows.`,
    },
    owns: [
      `src/query.ts#queryCollectionOptions`,
      `src/query-sync.ts`,
      `src/query-extensions.ts`,
    ],
    histories: {
      arbitrary: history,
      runs: 40,
      fixedSeeds: [20261124],
      states: routes.map(stateName),
      constructed: routes.map((route) => ({
        name: stateName(route),
        enters: [stateName(route)],
        build: (base: History): History => ({ ...base, ...route }),
      })),
      fixed: [
        ...([`text prefix`, `numeric endpoint`] as const).flatMap(
          (transition) =>
            [false, true].map((reverseAnswer) => ({
              name: `${transition === `numeric endpoint` ? `numeric endpoint after secondary move, ` : ``}homogeneous tied endpoints move earlier, ${reverseAnswer ? `reversed` : `ordered`} extraction`,
              history: {
                topology: `cursor continuation` as const,
                transition,
                digit: 2,
                newFirst: 10,
                oldSecondary: 10,
                newSecondary: 1,
                firstId: 0,
                idStep: 1,
                reverseTie: false,
                reverseAnswer,
                functionKey: false,
                moveGap: true,
              },
            })),
        ),
        ...(
          [`string sibling prefixes`, `numeric sibling prefixes`] as const
        ).flatMap((topology) =>
          [false, true].flatMap((functionKey) =>
            [false, true].map((reverseAnswer) => ({
              name: `${topology} with two insertions, ${functionKey ? `function` : `static`} key, ${reverseAnswer ? `reversed` : `ordered`} extraction`,
              history: {
                topology,
                transition: `text prefix` as const,
                digit: 2,
                newFirst: 10,
                oldSecondary: 10,
                newSecondary: 1,
                firstId: 0,
                idStep: 1,
                reverseTie: false,
                reverseAnswer,
                functionKey,
                moveGap: true,
              },
            })),
          ),
        ),
      ],
    },
    // The authored current order places these rows through the old retained
    // endpoint. The sibling's old prefix contains its last row after either
    // one or two intervening insertions. Current values for that whole prefix
    // or a report form the allowed set; no endpoint identity is prescribed.
    model: (h) => ({
      prefix: plan(h).after.slice(
        0,
        h.topology === `cursor continuation` || !h.moveGap ? 3 : 4,
      ),
    }),
    driver: drive,
    check,
    calibrations: [
      {
        name: `rejects raw rows that violate their actual finite ordered request`,
        history: { constructed: stateName(routes[0]!) },
        law: `provider request fulfillment`,
        corrupt: (trace) =>
          trace.map((o) =>
            o.checkpoint === `answers`
              ? {
                  ...o,
                  value: (o.value as Array<Answer>).map((answer, index) =>
                    index === 0
                      ? { ...answer, rows: [...answer.rows].reverse() }
                      : answer,
                  ),
                }
              : o,
          ),
      },
      {
        name: `rejects an actual order change hidden by a preordered fixture`,
        history: { constructed: stateName(routes[0]!) },
        law: `provider request fulfillment`,
        corrupt: (trace) =>
          trace.map((o) =>
            o.checkpoint === `answers`
              ? {
                  ...o,
                  value: (o.value as Array<Answer>).map((answer, index) =>
                    index === 0
                      ? {
                          ...answer,
                          request: {
                            ...answer.request,
                            orderBy: answer.request.orderBy!.map(
                              (term, termIndex) =>
                                termIndex === answer.request.orderBy!.length - 1
                                  ? {
                                      ...term,
                                      compareOptions: {
                                        ...term.compareOptions,
                                        direction:
                                          term.compareOptions.direction ===
                                          `asc`
                                            ? `desc`
                                            : `asc`,
                                      },
                                    }
                                  : term,
                            ),
                          },
                        }
                      : answer,
                  ),
                }
              : o,
          ),
      },

      {
        name: `rejects a lost prefix hidden by a missing report`,
        history: { constructed: stateName(routes[0]!) },
        law: `served prefix whole or reported`,
        corrupt: (trace) =>
          trace.map((o) =>
            o.checkpoint === `applied refetch cut`
              ? { ...o, value: { rows: [], reports: 0 } }
              : o,
          ),
      },
      {
        name: `rejects a generated construction without its actual pages`,
        history: { constructed: stateName(routes[0]!) },
        law: `constructed reach`,
        corrupt: (trace) => trace.filter((o) => o.checkpoint !== `reach`),
      },
    ],
    timeout: 120_000,
  })
}
