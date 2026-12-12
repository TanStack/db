/**
 * An autonomous refetch must not report a page shift when its changed first
 * page ends at or after its old end and has no later page in the same
 * predicate and order scope. An unrelated ordered demand supplies no such
 * page. This is the primary ordered-prefix owner's existing negative report
 * law, exercised at the direct subscription boundary. Its no-later-page
 * premise uses the full requested order, not only the leading value.
 *
 * ```ts
 * queryClient.refetchQueries({ queryKey, exact: true }) // → no invalidation without a later endpoint
 * // → at most one invalidation when a retained peer extends the full order
 * ```
 *
 * LoadSubsetFn permits keeping each served prefix whole or reporting its
 * invalidation. The Query Collection guide requires a deterministic total
 * order. A peer with an equal leading value but a later ID therefore does
 * extend the range when ID is the requested tie-breaker. Such a changed page
 * may report once, or keep the prefix whole without reporting. Equal leading
 * values alone do not establish the negative law's no-later-page premise.
 *
 * Two subscriptions retain complete finite demands. The histories delete
 * the main demand's first row and refetch only its exact Query. Peers vary
 * predicate, order, or width within one leading tie. An exhausted pair with
 * different limits supplies an equal full endpoint. Homogeneous numeric ranks,
 * widths and Query key forms vary (2026-11-30 ordered-pagination decision). Public report events are compared after the
 * refetch applies. No live-query loader can repair or suppress that event.
 * This oracle owns report scope, not general row ownership or provider
 * pagination. It uses no production identity or comparator for its judgment.
 */
import fc from 'fast-check'
import { IR, createCollection, eq } from '@tanstack/db'
import { QueryClient } from '@tanstack/query-core'
import { oracleProperty } from '../../db/tests/oracle-config.js'
import { evaluateReferenceExpression } from '../../db/tests/reference-expression-oracle'
import { queryCollectionOptions } from '../src/query'
import { settle } from './refetch-ordered-prefix-support'
import type { LoadSubsetOptions } from '@tanstack/db'
import type { QueryKey } from '@tanstack/query-core'
import type { Observation, Verdict } from '../../db/tests/oracle-config.js'

type Topology =
  | `different predicate`
  | `different order`
  | `same leading/later full end`
  | `equal full end`
type Group = `main` | `peer`
type Row = { id: number; rank: number; group: Group }
type History = {
  topology: Topology
  functionKey: boolean
  firstId: number
  firstRank: number
  step: number
  width: number
}
type Demand = { group: Group; direction: `asc` | `desc`; limit: number }
type Answer = {
  groups: Array<Group>
  direction: `asc` | `desc`
  limit: number
  ids: Array<number>
  ranks: Array<number>
}
type Result = { outcome: `fulfilled` | `rejected`; error: string | null }

const topologies: Array<Topology> = [
  `different predicate`,
  `different order`,
  `same leading/later full end`,
  `equal full end`,
]
const history = fc.record({
  topology: fc.constantFrom(...topologies),
  functionKey: fc.boolean(),
  firstId: fc.integer({ min: 0, max: 20 }),
  firstRank: fc.integer({ min: -20, max: 20 }),
  step: fc.integer({ min: 1, max: 5 }),
  width: fc.integer({ min: 1, max: 3 }),
})

// These authored plans construct the law's premises. Distinct predicates
// separate disjoint groups; reverse order separates the same filtered rows;
// different widths within one tie retain distinct Queries with later full
// endpoints. Appended exhausted demands have distinct limits and equal full
// endpoints. The original width, ID, rank, step and key domains remain intact.
function plan(h: History) {
  const exhausted = h.topology === `equal full end`
  const tied = exhausted || h.topology === `same leading/later full end`
  const main: Demand = {
    group: `main`,
    direction: `asc`,
    limit: h.width + (exhausted ? 1 : 0),
  }
  const peer: Demand = {
    group: h.topology === `different predicate` ? `peer` : `main`,
    direction: h.topology === `different order` ? `desc` : `asc`,
    limit: main.limit + (tied ? 1 : 0),
  }
  const rows: Array<Row> = Array.from(
    { length: exhausted ? main.limit : 3 * h.width + 3 },
    (_, i) => ({
      id: h.firstId + i,
      group: `main`,
      rank: h.firstRank + (tied ? 0 : i * h.step),
    }),
  )
  if (h.topology === `different predicate`) {
    rows.push(
      ...Array.from({ length: h.width + 3 }, (_, i): Row => ({
        id: h.firstId + rows.length + i,
        group: `peer`,
        rank: h.firstRank + (20 + i) * h.step,
      })),
    )
  }
  return { rows, main, peer, deleteId: h.firstId }
}

const stateName = (topology: Topology, functionKey: boolean) =>
  `${topology} peer with ${functionKey ? `function` : `static`} key`
const routes = topologies.flatMap((topology) =>
  [false, true].map((functionKey) => ({ topology, functionKey })),
)
const requirements = new WeakMap<object, ReadonlyArray<string>>()
let sequence = 0

// Reach uses actual returned scopes and endpoints, not the topology label.
// The main page must change keys without moving its full endpoint earlier.
// Both direct demands remain active and the peer has the requested geometry.
function reached(
  h: History,
  before: Answer | undefined,
  peer: Answer | undefined,
  after: Answer | undefined,
  activeQueries: number,
): boolean {
  if (!before || !peer || !after || activeQueries !== 2) return false
  const end = before.ranks.at(-1)
  const nextEnd = after.ranks.at(-1)
  const peerEnd = peer.ranks.at(-1)
  const endId = before.ids.at(-1)
  const nextEndId = after.ids.at(-1)
  const peerEndId = peer.ids.at(-1)
  if (
    end === undefined ||
    nextEnd === undefined ||
    peerEnd === undefined ||
    endId === undefined ||
    nextEndId === undefined ||
    peerEndId === undefined ||
    before.direction !== `asc` ||
    nextEnd < end ||
    (nextEnd === end && nextEndId < endId) ||
    JSON.stringify(before.ids) === JSON.stringify(after.ids)
  )
    return false
  const samePredicate =
    JSON.stringify(before.groups) === JSON.stringify(peer.groups)
  switch (h.topology) {
    case `different predicate`:
      return (
        !samePredicate && peer.direction === before.direction && peerEnd > end
      )
    case `different order`:
      return (
        samePredicate && peer.direction !== before.direction && peerEnd > end
      )
    case `same leading/later full end`:
      return (
        samePredicate &&
        peer.direction === before.direction &&
        peerEnd === end &&
        peerEndId > endId
      )
    case `equal full end`:
      return (
        samePredicate &&
        peer.direction === before.direction &&
        peerEnd === end &&
        peerEndId === endId &&
        nextEndId === endId &&
        after.ids.length > 0 &&
        before.ids.length === before.limit &&
        peer.ids.length < peer.limit
      )
  }
}

async function drive(
  h: History,
  observe: (cut: string, value: unknown) => void,
) {
  const authored = plan(h)
  const backend = new Map(authored.rows.map((row) => [row.id, row]))
  const id = `refetch-read-scope-${sequence++}`
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
    },
  })
  let role: `main` | `peer` = `main`
  let mainKey: QueryKey | undefined
  let functionCalls = 0
  let reports = 0
  const answers: Array<{ role: `main` | `peer`; answer: Answer }> = []
  const key = (options: LoadSubsetOptions): QueryKey => {
    functionCalls++
    const { where, orderBy, limit, offset, cursor } = options
    return Object.values({ where, orderBy, limit, offset, cursor }).every(
      (v) => v === undefined,
    )
      ? [id]
      : [id, JSON.stringify({ where, orderBy, limit, offset, cursor })]
  }
  const collection = createCollection(
    queryCollectionOptions<Row>({
      id,
      queryClient: client,
      queryKey: h.functionKey ? key : [id],
      syncMode: `on-demand`,
      getKey: (row) => row.id,
      queryFn: (context) => {
        const storedOptions: unknown = context.meta?.loadSubsetOptions
        const options = storedOptions as LoadSubsetOptions | undefined
        if (!options?.orderBy?.length || options.limit === undefined)
          throw new Error(
            `The read-scope provider requires a finite ordered demand`,
          )
        const direction = options.orderBy[0]!.compareOptions.direction
        const matches = (row: Row) =>
          options.where === undefined ||
          evaluateReferenceExpression(options.where, row) === true
        const rows = [...backend.values()]
          .filter(matches)
          .sort(
            (a, b) =>
              (direction === `desc` ? b.rank - a.rank : a.rank - b.rank) ||
              a.id - b.id,
          )
          .slice(0, options.limit)
        answers.push({
          role,
          answer: {
            groups: ([`main`, `peer`] as const).filter((group) =>
              matches({ id: -1, rank: 0, group }),
            ),
            direction,
            limit: options.limit,
            ids: rows.map((row) => row.id),
            ranks: rows.map((row) => row.rank),
          },
        })
        if (role === `main`) mainKey = context.queryKey
        return rows.map((row) => ({ ...row }))
      },
    }),
  )
  collection.on(`loadedSubsets:invalidated`, () => {
    reports++
  })
  const subscriptions: Array<ReturnType<typeof collection.subscribeChanges>> =
    []
  const perform = async () => {
    collection.startSyncImmediate()
    for (const [name, demand] of [
      [`main`, authored.main],
      [`peer`, authored.peer],
    ] as const) {
      role = name
      const subscription = collection.subscribeChanges(() => {}, {
        includeInitialState: false,
      })
      subscriptions.push(subscription)
      let result: true | Promise<void> | undefined
      let outcome: Result = { outcome: `fulfilled`, error: null }
      const where = eq(new IR.PropRef([`group`]), demand.group)
      const orderBy: Array<IR.OrderByClause> = [
        {
          expression: new IR.PropRef([`rank`]),
          compareOptions: {
            direction: demand.direction,
            nulls: `last`,
            stringSort: `lexical`,
          },
        },
        {
          expression: new IR.PropRef([`id`]),
          compareOptions: {
            direction: `asc`,
            nulls: `last`,
            stringSort: `lexical`,
          },
        },
      ]
      try {
        subscription.requestSnapshot({
          where,
          orderBy,
          limit: demand.limit,
          onLoadSubsetResult: (loaded) => {
            result = loaded
          },
        })
        await result
      } catch (error) {
        outcome = { outcome: `rejected`, error: String(error) }
      }
      observe(`${name} acquisition`, {
        ...outcome,
        started: result !== undefined,
      })
      if (outcome.outcome === `rejected`) return
      if (result === undefined)
        throw new Error(`The ${name} acquisition supplied no load result`)
    }
    const before = answers.find((answer) => answer.role === `main`)?.answer
    const peer = answers.find((answer) => answer.role === `peer`)?.answer
    backend.delete(authored.deleteId)
    role = `main`
    if (mainKey === undefined)
      throw new Error(`The main demand did not start its Query`)
    let outcome: Result = { outcome: `fulfilled`, error: null }
    try {
      await client.refetchQueries(
        { queryKey: mainKey, exact: true },
        { throwOnError: true },
      )
    } catch (error) {
      outcome = { outcome: `rejected`, error: String(error) }
    }
    await settle()
    observe(`exact Query refetch`, outcome)
    if (outcome.outcome === `rejected`) return
    const after = answers.at(-1)?.answer
    const active = client
      .getQueryCache()
      .findAll({ queryKey: [id], type: `active` }).length
    if (reached(h, before, peer, after, active))
      observe(`reach`, stateName(h.topology, functionCalls > 0))
    observe(`report cut`, reports)
    observe(
      `source cut`,
      [...collection.values()].map(({ id: rowId, rank, group }) => ({
        id: rowId,
        rank,
        group,
      })),
    )
    observe(`completed`, true)
  }
  let primary: unknown
  let failed = false
  try {
    await perform()
  } catch (error) {
    failed = true
    primary = error
  }
  const failures: Array<unknown> = []
  for (const subscription of subscriptions) {
    try {
      subscription.unsubscribe()
    } catch (error) {
      failures.push(error)
    }
  }
  try {
    await collection.cleanup()
  } catch (error) {
    failures.push(error)
  }
  try {
    client.clear()
  } catch (error) {
    failures.push(error)
  }
  if (failed) {
    if (failures.length)
      throw new AggregateError(
        [primary, ...failures],
        `Read-scope history and cleanup failed`,
        { cause: primary },
      )
    throw primary
  }
  if (failures.length)
    throw new AggregateError(failures, `Read-scope cleanup failed`)
}

// Expected rows are a finite recomputation of the current main prefix. No
// production identity, page classifier, comparator, or endpoint fold is used.
// The negative law forbids reports only for an unrelated peer or an equal
// full endpoint. A later full endpoint permits either prefix preservation or
// one report; changed membership provides the required report relevance.
function model(h: History) {
  const authored = plan(h)
  return {
    reports: h.topology === `same leading/later full end` ? [0, 1] : [0],
    prefix: authored.rows
      .filter((row) => row.group === `main` && row.id !== authored.deleteId)
      .sort((a, b) => a.rank - b.rank || a.id - b.id)
      .slice(0, authored.main.limit),
  }
}

function check(
  h: History,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof model>,
): Verdict {
  const operations = [
    `main acquisition`,
    `peer acquisition`,
    `exact Query refetch`,
  ]
  // A rejected public operation is already an observation of the promised
  // result. Missing later cuts may instead come from a setup/runtime error;
  // without completion, leave that original driver error to the framework.
  for (const checkpoint of operations) {
    const observed = trace.find((o) => o.checkpoint === checkpoint)?.value as
      (Result & { started?: boolean }) | undefined
    if (observed?.outcome === `rejected`)
      return {
        kind: `violation`,
        law: `ordered demand completion`,
        checkpoint,
        difference: `Expected a complete successful demand; observed ${JSON.stringify(observed)}`,
      }
  }
  const reports = trace.find((o) => o.checkpoint === `report cut`)
  if (reports && !expected.reports.includes(reports.value as number))
    return {
      kind: `violation`,
      law: `ordered report scope`,
      checkpoint: `report cut`,
      difference: `Expected report count in ${JSON.stringify(expected.reports)} for ${h.topology}; observed ${JSON.stringify(reports.value)}`,
    }
  const source = trace.find((o) => o.checkpoint === `source cut`)
  if (reports?.value === 0 && source) {
    const rows = source.value as Array<Row>
    const missing = expected.prefix.filter(
      (row) =>
        !rows.some(
          (observed) =>
            observed.id === row.id &&
            observed.rank === row.rank &&
            observed.group === row.group,
        ),
    )
    if (missing.length)
      return {
        kind: `violation`,
        law: `served prefix whole or reported`,
        checkpoint: `source cut`,
        difference: `A refetch lost ${JSON.stringify(missing)} without an invalidation report`,
      }
  }
  if (!trace.some((o) => o.checkpoint === `completed` && o.value === true))
    return { kind: `pass` }
  // A completed history owes every named cut, including its zero report
  // observation and required reach. Do not let an empty recorder pass.
  for (const checkpoint of [...operations, `report cut`, `source cut`]) {
    const observation = trace.find((o) => o.checkpoint === checkpoint)
    const result = observation?.value as
      (Result & { started?: boolean }) | undefined
    if (
      observation === undefined ||
      (checkpoint !== `report cut` &&
        checkpoint !== `source cut` &&
        (result?.outcome !== `fulfilled` || result.started === false))
    )
      return {
        kind: `violation`,
        law: `read-scope observation completeness`,
        checkpoint,
        difference: `A completed history omitted a successful ${checkpoint} observation`,
      }
  }
  const entered = new Set(
    trace.filter((o) => o.checkpoint === `reach`).map((o) => o.value),
  )
  const missing = (requirements.get(h) ?? []).filter(
    (name) => !entered.has(name),
  )
  return missing.length
    ? {
        kind: `violation`,
        law: `constructed reach`,
        checkpoint: `report cut`,
        difference: `Missing generated construction states: ${missing.join(`, `)}`,
      }
    : { kind: `pass` }
}

export function registerRefetchReadScopeOracle(): void {
  oracleProperty({
    id: `query-db.refetch-read-scope`,
    law: {
      statement: `For every changed first page whose full endpoint stays equal or later and which has no later page in its predicate and order scope, its autonomous refetch emits no loaded-subset invalidation report. An equal-leading peer with a later full endpoint permits zero or one report; without a report the current served prefix stays whole.`,
      authority: `refetch-ordered-prefix-oracle.test.ts, existing no-later-page negative report, report-relevance and one-report-per-step laws; LoadSubsetFn prefix-or-report contract; Query Collection guide, Server pagination with live queries, deterministic total order.`,
      limits: `Direct retained subscription demands, numeric ranks followed by unique ascending ID, width parameter 1 to 3, deletion of the main head, and one exact Query refetch. Peers differ in predicate, direction, or limit within one leading tie. Equal full endpoints use exhausted main limits width+1 and peer limits width+2. No live-query repair, provider paging, persistence, cancellation, or general ownership judgment.`,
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
      states: routes.map(({ topology, functionKey }) =>
        stateName(topology, functionKey),
      ),
      constructed: routes.map((route) => ({
        name: stateName(route.topology, route.functionKey),
        enters: [stateName(route.topology, route.functionKey)],
        build: (base: History): History => {
          const built = { ...base, ...route }
          requirements.set(built, [
            stateName(route.topology, route.functionKey),
          ])
          return built
        },
      })),
    },
    model,
    driver: drive,
    check,
    calibrations: [
      {
        name: `rejects a report caused by an unrelated peer`,
        history: { constructed: stateName(`different predicate`, false) },
        law: `ordered report scope`,
        corrupt: (trace) =>
          trace.map((o) =>
            o.checkpoint === `report cut` ? { ...o, value: 1 } : o,
          ),
      },
      {
        name: `rejects a report for equal full endpoints`,
        history: { constructed: stateName(`equal full end`, false) },
        law: `ordered report scope`,
        corrupt: (trace) =>
          trace.map((o) =>
            o.checkpoint === `report cut` ? { ...o, value: 1 } : o,
          ),
      },
      ...[0, 1].map((reports) => ({
        name: `accepts ${reports} report for a later full endpoint and rejects a duplicate burst`,
        history: {
          constructed: stateName(`same leading/later full end`, false),
        },
        law: `ordered report scope`,
        corrupt: (trace: ReadonlyArray<Observation>, h: History) => {
          const permitted = trace.map((o) =>
            o.checkpoint === `report cut`
              ? { ...o, value: reports }
              : reports === 1 && o.checkpoint === `source cut`
                ? { ...o, value: [] }
                : o,
          )
          const accepted = check(h, permitted, model(h))
          if (accepted.kind !== `pass`)
            throw new Error(
              `The shared comparison rejected permitted report count ${reports}: ${JSON.stringify(accepted)}`,
            )
          return permitted.map((o) =>
            o.checkpoint === `report cut` ? { ...o, value: 2 } : o,
          )
        },
      })),
      {
        name: `rejects a lost prefix without a report for a later full endpoint`,
        history: {
          constructed: stateName(`same leading/later full end`, false),
        },
        law: `served prefix whole or reported`,
        corrupt: (trace) =>
          trace.map((o) =>
            o.checkpoint === `report cut`
              ? { ...o, value: 0 }
              : o.checkpoint === `source cut`
                ? { ...o, value: [] }
                : o,
          ),
      },
      {
        name: `rejects a generated construction without its scoped peer`,
        history: { constructed: stateName(`different predicate`, false) },
        law: `constructed reach`,
        corrupt: (trace) => trace.filter((o) => o.checkpoint !== `reach`),
      },
    ],
    timeout: 120_000,
  })
}
