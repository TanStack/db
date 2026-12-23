/**
 * This oracle owns when an on-demand Query Collection may report a
 * loaded-subset invalidation, checked on the Collection's
 * `loadedSubsets:invalidated` events, event-time snapshots and the public
 * window. It owns `src/query.ts#queryCollectionOptions`, `src/query-sync.ts`
 * and `src/query-extensions.ts`.
 *
 * ```ts
 * queryClient.refetchQueries({ predicate })    // → may report after its writes are accepted, while an optimistic transaction holds their application
 *                                              // → the report establishes no visible rows, settles no subset load and exposes no partial window
 *                                              // → one report for the qualifying replies received while one notification is queued
 *                                              // → a report, when a served prefix is missing rows
 * queryClient.invalidateQueries({ predicate }) // → the same
 * ```
 *
 * A loaded-subset invalidation reports coverage; it establishes no visible
 * rows and settles no subset load. An adapter may report after its writes
 * are accepted while an optimistic transaction still holds their application.
 * Reporting later is also permitted. Qualifying replies received while one
 * notification is pending coalesce; a reply after delivery may report again
 * within the same public action. Authority: decision
 * ordered-pagination-contract-2026-11-30, Invalidation after acceptance and
 * Per-turn coalescing; LoadSubsetFn applied settlement; live-query architecture
 * Ordered requests and Atomic window publication.
 *
 * Two native Query receiving histories distinguish these promises. One delays
 * a real commit's acceptance and then holds its applied receipt behind an
 * optimistic payload update. Event-time snapshots check both boundaries and
 * the public window. During application release, callbacks may expose the old
 * or final complete window; no partial window is allowed. The other retains overlapping complete prefixes in
 * several numeric scopes, and releases complete refetch replies in controlled
 * bursts separated by notification delivery. A missing current prefix needs a
 * report, while two reports for one burst are redundant. The whole action may
 * legitimately report more than once.
 *
 * Numeric source rows, static/function Query keys, ascending/descending order,
 * and Query refetch/invalidation are constructed. Expected rows come from
 * authored arrays, not Query's endpoint classifier or timer state. Limits:
 * one runtime, finite homogeneous numeric columns, controlled sync wrappers,
 * one optimistic payload hold, and bounded zero-timer notification cuts. No
 * follower-tab, provider-conformance, arbitrary delay, or repair-work claim.
 */
import { isDeepStrictEqual } from 'node:util'
import fc from 'fast-check'
import { QueryClient } from '@tanstack/query-core'
import { vi } from 'vitest'
import {
  BasicIndex,
  IR,
  createCollection,
  createLiveQueryCollection,
  eq,
  getLoadSubsetDemandKey,
  whenSyncAccepted,
  withAcceptedReceipt,
} from '@tanstack/db'
import { oracleProperty } from '../../db/tests/oracle-config.js'
import { evaluateReferenceExpression } from '../../db/tests/reference-expression-oracle'
import { queryCollectionOptions } from '../src/query'
import type { LoadSubsetOptions, SyncAppliedReceipt } from '@tanstack/db'
import type { QueryKey } from '@tanstack/query-core'
import type { Observation, Verdict } from '../../db/tests/oracle-config.js'

type Row = { id: number; rank: number; group: number; stamp: number }
const shared = {
  firstId: fc.integer({ min: 0, max: 30 }),
  firstRank: fc.integer({ min: -10, max: 10 }),
  spacing: fc.integer({ min: 1, max: 5 }),
  width: fc.integer({ min: 1, max: 3 }),
  direction: fc.constantFrom(`asc` as const, `desc` as const),
  functionKey: fc.boolean(),
  refresh: fc.constantFrom(`refetch` as const, `invalidate` as const),
}
const acceptedHistory = fc.record(shared)
type AcceptedHistory =
  typeof acceptedHistory extends fc.Arbitrary<infer H> ? H : never
const burstHistory = fc.record({
  ...shared,
  groups: fc.integer({ min: 2, max: 4 }),
  schedule: fc.constantFrom(
    `together` as const,
    `two turns` as const,
    `one per turn` as const,
  ),
})
type BurstHistory =
  typeof burstHistory extends fc.Arbitrary<infer H> ? H : never

function gate() {
  let resolve!: () => void
  let reject!: (error: unknown) => void
  const promise = new Promise<void>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}
async function turns(count = 4) {
  for (let i = 0; i < count; i++)
    await new Promise((resolve) => setTimeout(resolve, 0))
}
async function until(premise: () => boolean, name: string) {
  for (let i = 0; i < 200; i++) {
    if (premise()) return
    await turns(1)
  }
  throw new Error(`The report-boundary driver did not establish ${name}`)
}
async function untilMicrotasks(premise: () => boolean, name: string) {
  for (let turn = 0; turn < 500; turn++) {
    if (premise()) return
    await Promise.resolve()
  }
  throw new Error(
    `The report-boundary driver did not establish ${name} before notification timers ran`,
  )
}
const project = ({ id, rank, group, stamp }: Row): Row => ({
  id,
  rank,
  group,
  stamp,
})
const orderRows = (rows: ReadonlyArray<Row>, direction: `asc` | `desc`) =>
  [...rows].sort(
    (a, b) =>
      (direction === `asc` ? a.rank - b.rank : b.rank - a.rank) || a.id - b.id,
  )
function initialRows(h: AcceptedHistory, group = 0): Array<Row> {
  const sign = h.direction === `asc` ? 1 : -1
  return Array.from({ length: h.width + 3 }, (_, i) => ({
    id: h.firstId + group * 32 + i,
    rank: h.firstRank + sign * (i + 2) * h.spacing,
    group,
    stamp: 0,
  }))
}
function orderBy(h: AcceptedHistory): Array<IR.OrderByClause> {
  return [`rank`, `id`].map((field) => ({
    expression: new IR.PropRef([field]),
    compareOptions: {
      direction: field === `rank` ? h.direction : `asc`,
      nulls: `first`,
      stringSort: `lexical`,
    },
  }))
}
export function answerReportBoundaryDemand(
  rows: ReadonlyArray<Row>,
  options: LoadSubsetOptions,
) {
  let selected = rows.filter(
    (row) =>
      !options.where ||
      evaluateReferenceExpression(options.where, row) === true,
  )
  // The cursor and offset are alternate encodings. Prefer the cursor when
  // present and never apply its offset a second time.
  if (options.cursor)
    selected = selected.filter(
      (row) =>
        evaluateReferenceExpression(options.cursor!.whereFrom, row) === true,
    )
  const offset = options.cursor ? 0 : (options.offset ?? 0)
  // This is provider interpretation, separate from the authored-history model.
  // Use the actual request's expressions and direction, then apply its bounds
  // even when it requests no ordering.
  if (options.orderBy?.length)
    selected.sort((a, b) => {
      for (const term of options.orderBy!) {
        const left = evaluateReferenceExpression(term.expression, a)
        const right = evaluateReferenceExpression(term.expression, b)
        if (typeof left !== `number` || typeof right !== `number`)
          throw new Error(
            `The report provider supports finite numeric order terms`,
          )
        const compared =
          term.compareOptions.direction === `desc` ? right - left : left - right
        if (compared !== 0) return compared
      }
      return 0
    })
  return selected
    .slice(
      offset,
      options.limit === undefined ? undefined : offset + options.limit,
    )
    .map(project)
}
function keyBuilder(id: string, calls: () => void) {
  return (options: LoadSubsetOptions): QueryKey => {
    calls()
    const demand = getLoadSubsetDemandKey(options)
    return demand === undefined ? [id] : [id, demand]
  }
}
function refresh(
  client: QueryClient,
  keys: ReadonlyArray<QueryKey>,
  kind: AcceptedHistory[`refresh`],
) {
  const predicate = (query: { queryKey: QueryKey }) =>
    keys.some((key) => isDeepStrictEqual(query.queryKey, key))
  return kind === `refetch`
    ? client.refetchQueries({ predicate }, { throwOnError: true })
    : client.invalidateQueries({ predicate }, { throwOnError: true })
}
async function finish(
  primary: { error: unknown } | undefined,
  cleanups: Array<() => unknown>,
) {
  const failures: Array<unknown> = []
  for (const cleanup of cleanups)
    try {
      await cleanup()
    } catch (error) {
      failures.push(error)
    }
  if (primary) {
    if (failures.length)
      throw new AggregateError(
        [primary.error, ...failures],
        `Report history and cleanup failed`,
        { cause: primary.error },
      )
    throw primary.error
  }
  if (failures.length)
    throw new AggregateError(failures, `Report history cleanup failed`)
}
let sequence = 0
const completed = `report history completed`
const routes = [false, true].flatMap((functionKey) =>
  ([`asc`, `desc`] as const).flatMap((direction) =>
    ([`refetch`, `invalidate`] as const).map((refreshKind) => ({
      functionKey,
      direction,
      refresh: refreshKind,
    })),
  ),
)
const acceptedState = (
  h: Pick<AcceptedHistory, `functionKey` | `direction` | `refresh`>,
) =>
  `${h.functionKey ? `function` : `static`} Query ${h.refresh}, ${h.direction}, accepted write held before application`
type Receipt = { accepted: boolean; applied: boolean; relevant: boolean }
type Timing = {
  phase: string
  accepted: number
  applied: number
  source: Array<Row>
  window: Array<{ id: number; rank: number }>
}

// Acceptance and application are actual receipt facts. A legal asynchronous
// sync wrapper delays forwarding one commit, then returns the core receipt's
// distinct acceptance and visibility moments to Query. The optimistic payload
// update changes no query membership or ordering, so it authorizes no partial
// window publication.
async function driveAccepted(
  h: AcceptedHistory,
  observe: (cut: string, value: unknown) => void,
) {
  const before = initialRows(h)
  const sign = h.direction === `asc` ? 1 : -1
  const added: Row = {
    id: h.firstId + h.width + 8,
    rank: h.firstRank - sign * h.spacing,
    group: 0,
    stamp: 0,
  }
  let backend = before
  const accept = gate()
  const hold = gate()
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
    },
  })
  const id = `accepted-query-report-${sequence++}`
  let functionCalls = 0
  let phase = `initial`
  let firstKey: QueryKey | undefined
  let freshRequested = false
  let freshAnswer:
    { rows: Array<Row>; limit?: number; offset?: number } | undefined
  let armed = false
  let delayed: Receipt | undefined
  const receipts: Array<Receipt> = []
  const reports: Array<Timing> = []
  const requests: Array<Timing> = []
  const publications: Array<Timing> = []
  const config = queryCollectionOptions<Row>({
    id,
    queryClient: client,
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    autoIndex: `eager`,
    defaultIndexType: BasicIndex,
    queryKey: h.functionKey
      ? keyBuilder(id, () => {
          functionCalls++
        })
      : [id],
    queryFn: ({ meta, queryKey }) => {
      const options = meta?.loadSubsetOptions
      if (!options)
        throw new Error(`Accepted-report provider requires subset request data`)
      if (
        options.orderBy?.length &&
        !options.cursor &&
        (options.offset ?? 0) === 0 &&
        firstKey === undefined
      )
        firstKey = queryKey
      const rows = answerReportBoundaryDemand(backend, options)
      if (
        freshRequested &&
        options.where &&
        [added, ...before].every(
          (row) => evaluateReferenceExpression(options.where!, row) === true,
        ) &&
        evaluateReferenceExpression(options.where, { ...added, group: 1 }) ===
          false
      )
        freshAnswer = {
          rows: rows.map(project),
          limit: options.limit,
          offset: options.offset,
        }
      return rows
    },
    onUpdate: async () => {
      await hold.promise
    },
  })
  const start = config.sync.sync
  const timing = (): Timing => ({
    phase,
    accepted: receipts.filter((r) => r.relevant && r.accepted).length,
    applied: receipts.filter((r) => r.relevant && r.applied).length,
    source: source.toArray.map(project),
    window: live.toArray.map(({ id: rowId, rank }) => ({ id: rowId, rank })),
  })
  config.sync = {
    ...config.sync,
    sync: (params) => {
      let writes: Array<Row> = []
      return start({
        ...params,
        begin: (options) => {
          writes = []
          params.begin(options)
        },
        write: (message) => {
          if (message.type !== `delete`) writes.push(project(message.value))
          params.write(message)
        },
        commit: (signal) => {
          const fact: Receipt = {
            accepted: false,
            applied: false,
            relevant: writes.some((row) => row.id === added.id),
          }
          receipts.push(fact)
          const forward = (): SyncAppliedReceipt => {
            const receipt = params.commit(signal)
            const accepted = whenSyncAccepted(receipt)
            if (accepted === true) fact.accepted = true
            else
              void accepted.then(
                () => {
                  fact.accepted = true
                },
                () => {},
              )
            if (receipt === true) fact.applied = true
            else
              void receipt.then(
                () => {
                  fact.applied = true
                },
                () => {},
              )
            return receipt
          }
          if (!armed || !fact.relevant) return forward()
          armed = false
          delayed = fact
          const accepted = gate()
          const visible = accept.promise.then(async () => {
            const receipt = forward()
            const acceptedReceipt = whenSyncAccepted(receipt)
            if (acceptedReceipt !== true) await acceptedReceipt
            accepted.resolve()
            return receipt === true ? undefined : receipt
          })
          void visible.catch(accepted.reject)
          return withAcceptedReceipt(visible, accepted.promise)
        },
        invalidateLoadedSubsets: () => {
          requests.push(timing())
          params.invalidateLoadedSubsets()
        },
      })
    },
  }
  const source = createCollection(config)
  const live = createLiveQueryCollection((q) =>
    q
      .from({ row: source })
      .orderBy(({ row }) => row.rank, h.direction)
      .orderBy(({ row }) => row.id, `asc`)
      .limit(h.width)
      .select(({ row }) => ({ id: row.id, rank: row.rank })),
  )
  source.on(`loadedSubsets:invalidated`, () => {
    reports.push(timing())
  })
  const stop = live.subscribeChanges(() => {
    publications.push(timing())
  })
  let transaction: ReturnType<typeof source.update> | undefined
  let pending: Promise<unknown> | undefined
  let freshSubscription: ReturnType<typeof source.subscribeChanges> | undefined
  let freshLoad: true | Promise<void> | undefined
  let freshOutcome: `pending` | `fulfilled` | `rejected` = `pending`
  let primary: { error: unknown } | undefined
  try {
    await live.preload()
    observe(`initial window`, timing())
    phase = `hold`
    transaction = source.update(h.firstId, (draft) => {
      draft.stamp++
    })
    await turns()
    const held = timing()
    observe(`held snapshot`, held)
    backend = [added, ...before]
    armed = true
    phase = `before acceptance`
    if (!firstKey)
      throw new Error(`The accepted-report provider acquired no ordered prefix`)
    pending = refresh(client, [firstKey], h.refresh)
    void pending.catch(() => {})
    await until(
      () => delayed !== undefined,
      `a complete reanswer waiting for acceptance`,
    )
    await turns()
    observe(`before acceptance`, { ...timing(), delayed: { ...delayed } })
    phase = `accepted held`
    accept.resolve()
    await until(() => delayed?.accepted === true, `real core acceptance`)
    if (!delayed)
      throw new Error(
        `The accepted-report driver lost its establishing receipt`,
      )
    await turns()
    observe(`accepted held`, { ...timing(), delayed: { ...delayed } })
    // This exact filtered demand did not exist in the original live query.
    // Its new complete answer includes the inserted head and must wait for
    // its own applied receipt, even if invalidation already reported.
    freshSubscription = source.subscribeChanges(() => {}, {
      includeInitialState: false,
    })
    const receiptsBefore = receipts.length
    freshRequested = true
    freshSubscription.requestSnapshot({
      where: eq(new IR.PropRef([`group`]), 0),
      orderBy: orderBy(h),
      limit: h.width + 2,
      onLoadSubsetResult: (result) => {
        freshLoad = result
      },
    })
    if (freshLoad === undefined)
      throw new Error(
        `The fresh report-boundary demand supplied no load result`,
      )
    if (freshLoad === true) freshOutcome = `fulfilled`
    else
      void freshLoad.then(
        () => {
          freshOutcome = `fulfilled`
        },
        () => {
          freshOutcome = `rejected`
        },
      )
    await until(
      () =>
        freshAnswer !== undefined &&
        receipts.slice(receiptsBefore).some((r) => r.accepted),
      `the fresh subset's complete answer and accepted application`,
    )
    await turns()
    observe(`fresh answer`, freshAnswer)
    observe(`fresh load held`, {
      outcome: freshOutcome,
      // The earlier accepted transaction may already establish the head.
      // Duplicate suppression need not write it twice for this fresh result.
      receipts: [delayed, ...receipts.slice(receiptsBefore)].map((r) => ({
        ...r,
      })),
    })
    if (
      delayed.accepted &&
      !delayed.applied &&
      functionCalls > 0 === h.functionKey
    )
      observe(`reach`, acceptedState(h))
    phase = `release`
    hold.resolve()
    await transaction.when(`settled`)
    await freshLoad
    await pending
    await turns(8)
    observe(`final window`, timing())
    observe(`receipt outcome`, { ...delayed })
    observe(`fresh load released`, freshOutcome)
    observe(`report calls`, requests)
    observe(`report events`, reports)
    observe(`publications`, publications)
    observe(completed, true)
  } catch (error) {
    primary = { error }
  }
  accept.resolve()
  hold.resolve()
  await finish(primary, [
    () => transaction?.when(`settled`),
    () => (freshLoad === true ? undefined : freshLoad?.catch(() => {})),
    () => pending?.catch(() => {}),
    () => freshSubscription?.unsubscribe(),
    () => stop.unsubscribe(),
    () => live.cleanup(),
    () => source.cleanup(),
    () => client.clear(),
  ])
}

function acceptedModel(h: AcceptedHistory) {
  const before = initialRows(h)
  const added = {
    id: h.firstId + h.width + 8,
    rank: h.firstRank - (h.direction === `asc` ? 1 : -1) * h.spacing,
    group: 0,
    stamp: 0,
  }
  const window = (rows: Array<Row>) =>
    orderRows(rows, h.direction)
      .slice(0, h.width)
      .map(({ id, rank }) => ({ id, rank }))
  return {
    initial: window(before),
    final: window([added, ...before]),
    freshRows: orderRows([added, ...before], h.direction).map(project),
  }
}
function violation(
  law: string,
  checkpoint: string,
  difference: string,
): Verdict {
  return { kind: `violation`, law, checkpoint, difference }
}
function checkAccepted(
  h: AcceptedHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof acceptedModel>,
): Verdict {
  const fact = (cut: string) =>
    trace.find((o) => o.checkpoint === cut)?.value as Timing | undefined
  const initial = fact(`initial window`)
  const held = fact(`held snapshot`)
  const final = fact(`final window`)
  // The payload-only overlay changes no window membership. Releasing the
  // accepted new head can therefore publish only the old or final complete
  // window, even when several source receipts apply during that release.
  const coherentRelease = (value: Timing) =>
    isDeepStrictEqual(value.window, expected.initial) ||
    isDeepStrictEqual(value.window, expected.final)
  if (initial && !isDeepStrictEqual(initial.window, expected.initial))
    return violation(
      `ordered window`,
      `initial window`,
      `Initial window differs from independent recomputation`,
    )
  if (final && !isDeepStrictEqual(final.window, expected.final))
    return violation(
      `ordered window`,
      `final window`,
      `Final window differs from independent recomputation`,
    )
  const freshAnswer = trace.find((o) => o.checkpoint === `fresh answer`)
  if (freshAnswer) {
    const actual = freshAnswer.value as {
      rows: Array<Row>
      limit?: number
      offset?: number
    }
    // Subscription snapshot headroom may widen the authored width while an
    // optimistic row is overlaid. The provider owes the actual request data.
    // Independent sorting still supplies every expected row and its values.
    const offset = actual.offset ?? 0
    const rows = expected.freshRows.slice(
      offset,
      actual.limit === undefined ? undefined : offset + actual.limit,
    )
    if (
      !isDeepStrictEqual(actual.rows, rows) ||
      !actual.rows.some((row) => row.id === expected.final[0]!.id)
    )
      return violation(
        `fresh subset premise`,
        `fresh answer`,
        `The distinct fresh demand did not receive its complete answer containing the new head`,
      )
  }
  for (const cut of [`before acceptance`, `accepted held`]) {
    const value = fact(cut)
    if (
      held &&
      value &&
      (!isDeepStrictEqual(value.source, held.source) ||
        !isDeepStrictEqual(value.window, expected.initial))
    )
      return violation(
        `held publication`,
        cut,
        `Accepted reports must not publish refetched rows while application is held`,
      )
  }
  for (const cut of [`report calls`, `report events`]) {
    const values = trace.find((o) => o.checkpoint === cut)?.value as
      Array<Timing> | undefined
    for (const value of values ?? []) {
      if (value.accepted === 0)
        return violation(
          `report after acceptance`,
          cut,
          `A report preceded acceptance of its establishing write`,
        )
      if (value.phase === `release` && !coherentRelease(value))
        return violation(
          `coherent release publication`,
          cut,
          `A release-time report exposed neither the old nor final complete window`,
        )
      if (
        held &&
        value.phase !== `release` &&
        (!isDeepStrictEqual(value.source, held.source) ||
          !isDeepStrictEqual(value.window, expected.initial))
      )
        return violation(
          `held publication`,
          cut,
          `A report established visible rows before application was released`,
        )
    }
  }
  const applied = trace.find((o) => o.checkpoint === `receipt outcome`)
    ?.value as Receipt | undefined
  const waiting = trace.find((o) => o.checkpoint === `accepted held`)?.value as
    (Timing & { delayed: Receipt }) | undefined
  if (waiting && (!waiting.delayed.accepted || waiting.delayed.applied))
    return violation(
      `applied settlement`,
      `accepted held`,
      `The accepted establishing receipt must remain pending while its writes are held`,
    )
  if (applied && (!applied.accepted || !applied.applied))
    return violation(
      `applied settlement`,
      `receipt outcome`,
      `The establishing receipt did not apply after release`,
    )
  const freshHeld = trace.find((o) => o.checkpoint === `fresh load held`)
    ?.value as { outcome: string; receipts: Array<Receipt> } | undefined
  if (
    freshHeld &&
    (freshHeld.outcome !== `pending` ||
      !freshHeld.receipts.some((r) => r.accepted && !r.applied))
  )
    return violation(
      `subset applied settlement`,
      `fresh load held`,
      `The fresh subset load must remain pending behind its accepted unapplied write`,
    )
  const freshReleased = trace.find(
    (o) => o.checkpoint === `fresh load released`,
  )
  if (freshReleased && freshReleased.value !== `fulfilled`)
    return violation(
      `subset applied settlement`,
      `fresh load released`,
      `The fresh subset did not fulfill after application`,
    )
  const publications = trace.find((o) => o.checkpoint === `publications`)
    ?.value as Array<Timing> | undefined
  for (const publication of publications ?? [])
    if (publication.phase === `release` && !coherentRelease(publication))
      return violation(
        `coherent release publication`,
        `publications`,
        `Application release exposed neither the old nor final complete window`,
      )
    else if (
      publication.phase !== `initial` &&
      publication.phase !== `release` &&
      !isDeepStrictEqual(publication.window, expected.initial)
    )
      return violation(
        `held publication`,
        `publications`,
        `A held operation published an incoherent window`,
      )
  if (!trace.some((o) => o.checkpoint === completed && o.value === true))
    return { kind: `pass` }
  for (const cut of [
    `initial window`,
    `held snapshot`,
    `before acceptance`,
    `accepted held`,
    `fresh load held`,
    `fresh answer`,
    `fresh load released`,
    `final window`,
    `receipt outcome`,
    `report calls`,
    `report events`,
    `publications`,
  ])
    if (!trace.some((o) => o.checkpoint === cut))
      return violation(
        `report observation completeness`,
        cut,
        `A completed report history omitted ${cut}`,
      )
  return trace.some(
    (o) => o.checkpoint === `reach` && o.value === acceptedState(h),
  )
    ? { kind: `pass` }
    : violation(
        `constructed reach`,
        completed,
        `Missing generated construction states: ${acceptedState(h)}`,
      )
}

const burstRoutes = routes.flatMap((route) =>
  ([`together`, `two turns`, `one per turn`] as const).map((schedule) => ({
    ...route,
    schedule,
  })),
)
const burstState = (
  h: Pick<BurstHistory, `functionKey` | `direction` | `refresh` | `schedule`>,
) =>
  `${h.functionKey ? `function` : `static`} Query ${h.refresh}, ${h.direction}, ${h.schedule} complete replies`
function burstPlan(h: BurstHistory) {
  const before = Array.from({ length: h.groups }, (_value, group) =>
    initialRows(h, group),
  ).flat()
  const sign = h.direction === `asc` ? 1 : -1
  const added = Array.from({ length: h.groups }, (_groupValue, group) =>
    Array.from({ length: h.width + 1 }, (_rowValue, i) => ({
      id: h.firstId + group * 32 + 16 + i,
      rank: h.firstRank - sign * (h.width - i + 1) * h.spacing,
      group,
      stamp: 0,
    })),
  ).flat()
  const groups = Array.from({ length: h.groups }, (_, i) => i)
  const batches =
    h.schedule === `together`
      ? [groups]
      : h.schedule === `two turns`
        ? [groups.slice(0, 1), groups.slice(1)]
        : groups.map((group) => [group])
  return { before, after: [...added, ...before], batches }
}
type BurstCut = {
  reports: number
  reportsBefore: number
  source: Array<Row>
  groups: Array<number>
  acceptedGroups: Array<number>
}
type BurstEvent = { batch: number; acceptedGroups: Array<number> }

// Two subscriptions in each scope retain complete prefixes of widths N and
// N+1. N+1 new rows precede them. Refetching only width N leaves a genuinely
// new gap unless the adapter independently keeps the larger prefix whole.
// Fake zero timers hold the queued-notification boundary while actual core
// acceptances arrive. Event-time acceptance facts still define coalescing:
// replacing timers with a legal earlier notification remains permitted.
// After the first report, coverage is already revoked globally. A later
// burst may report again, but it need not revoke that same coverage twice.
async function driveBursts(
  h: BurstHistory,
  observe: (cut: string, value: unknown) => void,
) {
  const plan = burstPlan(h)
  let backend = plan.before
  let active = false
  let batch = -1
  let functionCalls = 0
  const id = `query-report-turns-${sequence++}`
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
    },
  })
  const gates = Array.from({ length: h.groups }, () => gate())
  const waiting = new Set<number>()
  const returned = new Set<number>()
  const accepted = new Set<number>()
  const keys = new Map<number, QueryKey>()
  const events: Array<BurstEvent> = []
  const config = queryCollectionOptions<Row>({
    id,
    queryClient: client,
    queryKey: h.functionKey
      ? keyBuilder(id, () => {
          functionCalls++
        })
      : [id],
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    queryFn: async ({ meta, queryKey }) => {
      const options = meta?.loadSubsetOptions
      if (!options)
        throw new Error(`Report-burst provider requires request data`)
      const selected = answerReportBoundaryDemand(backend, options)
      const group = selected[0]?.group
      if (group === undefined)
        throw new Error(`The controlled report scope must be nonempty`)
      if (options.limit === h.width) {
        keys.set(group, queryKey)
        if (active) {
          waiting.add(group)
          await gates[group]!.promise
          returned.add(group)
        }
      }
      return selected
    },
  })
  const start = config.sync.sync
  config.sync = {
    ...config.sync,
    sync: (params) => {
      let writes: Array<Row> = []
      return start({
        ...params,
        begin: (options) => {
          writes = []
          params.begin(options)
        },
        write: (message) => {
          if (message.type !== `delete`) writes.push(project(message.value))
          params.write(message)
        },
        commit: (signal) => {
          const receipt = params.commit(signal)
          const groups = writes
            .filter((row) => !plan.before.some((old) => old.id === row.id))
            .map((row) => row.group)
          const acceptance = whenSyncAccepted(receipt)
          const mark = () => {
            for (const group of groups) accepted.add(group)
          }
          if (acceptance === true) mark()
          else void acceptance.then(mark, () => {})
          return receipt
        },
      })
    },
  }
  const source = createCollection(config)
  source.on(`loadedSubsets:invalidated`, () =>
    events.push({ batch, acceptedGroups: [...accepted] }),
  )
  const subscriptions: Array<ReturnType<typeof source.subscribeChanges>> = []
  let pending: Promise<unknown> | undefined
  let primary: { error: unknown } | undefined
  try {
    source.startSyncImmediate()
    for (let group = 0; group < h.groups; group++)
      for (const limit of [h.width, h.width + 1]) {
        const subscription = source.subscribeChanges(() => {}, {
          includeInitialState: false,
        })
        subscriptions.push(subscription)
        let result: true | Promise<void> | undefined
        subscription.requestSnapshot({
          where: eq(new IR.PropRef([`group`]), group),
          orderBy: orderBy(h),
          limit,
          onLoadSubsetResult: (value) => {
            result = value
          },
        })
        if (result === undefined)
          throw new Error(`The report subscription supplied no load result`)
        await result
      }
    await turns()
    observe(`initial reports`, events.length)
    vi.useFakeTimers({ toFake: [`setTimeout`, `clearTimeout`] })
    backend = plan.after
    active = true
    pending = refresh(client, [...keys.values()], h.refresh)
    void pending.catch(() => {})
    await untilMicrotasks(
      () => waiting.size === h.groups,
      `all complete refetch replies held`,
    )
    for (const [index, groups] of plan.batches.entries()) {
      batch = index
      const before = events.length
      for (const group of groups) gates[group]!.resolve()
      await untilMicrotasks(
        () =>
          groups.every((group) => returned.has(group) && accepted.has(group)),
        `the burst's actual accepted replies`,
      )
      await vi.runOnlyPendingTimersAsync()
      observe(`burst ${index}`, {
        reports: events.length - before,
        reportsBefore: before,
        source: source.toArray.map(project),
        groups: [...groups],
        acceptedGroups: [...accepted],
      } satisfies BurstCut)
    }
    await pending
    await vi.runAllTimersAsync()
    observe(`events`, events)
    if (
      functionCalls > 0 === h.functionKey &&
      returned.size === h.groups &&
      accepted.size === h.groups &&
      keys.size === h.groups
    )
      observe(`reach`, burstState(h))
    observe(completed, true)
  } catch (error) {
    primary = { error }
  }
  for (const wait of gates) wait.resolve()
  await finish(primary, [
    () => (vi.isFakeTimers() ? vi.runAllTimersAsync() : undefined),
    () => pending?.catch(() => {}),
    ...subscriptions.map((subscription) => () => subscription.unsubscribe()),
    () => source.cleanup(),
    () => client.clear(),
    () => vi.useRealTimers(),
  ])
}
function burstModel(h: BurstHistory) {
  const plan = burstPlan(h)
  return {
    batches: plan.batches,
    prefix: (group: number) => {
      const end = orderRows(
        plan.before.filter((row) => row.group === group),
        h.direction,
      )[h.width]!
      return orderRows(
        plan.after.filter((row) => row.group === group),
        h.direction,
      ).filter((row) =>
        h.direction === `asc` ? row.rank <= end.rank : row.rank >= end.rank,
      )
    },
  }
}
function checkBursts(
  h: BurstHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof burstModel>,
): Verdict {
  const initial = trace.find((o) => o.checkpoint === `initial reports`)
  if (initial && initial.value !== 0)
    return violation(
      `acquisitions do not report`,
      `initial reports`,
      `Loader acquisitions must not report autonomous invalidation`,
    )
  const events = trace.find((o) => o.checkpoint === `events`)?.value as
    Array<BurstEvent> | undefined
  let consumed: Array<number> = []
  for (const event of events ?? []) {
    if (!event.acceptedGroups.some((group) => !consumed.includes(group)))
      return violation(
        `one report per queued burst`,
        `events`,
        `A notification had no qualifying acceptance after the preceding delivery`,
      )
    consumed = event.acceptedGroups
  }
  for (const [index] of expected.batches.entries()) {
    const cut = `burst ${index}`
    const actual = trace.find((o) => o.checkpoint === cut)?.value as
      BurstCut | undefined
    if (!actual) continue
    const missing = actual.groups
      .flatMap((group) => expected.prefix(group))
      .filter(
        (row) =>
          !actual.source.some((stored) => isDeepStrictEqual(stored, row)),
      )
    if (missing.length && actual.reportsBefore === 0 && actual.reports === 0)
      return violation(
        `served prefix whole or reported`,
        cut,
        `The changed prefix lost ${JSON.stringify(missing)} before coverage was ever revoked`,
      )
    if (!actual.groups.every((group) => actual.acceptedGroups.includes(group)))
      return violation(
        `report receipt evidence`,
        cut,
        `The burst did not observe every establishing acceptance`,
      )
    if (
      events &&
      actual.reports !== events.filter((event) => event.batch === index).length
    )
      return violation(
        `report observation completeness`,
        cut,
        `The burst omitted or duplicated a public report observation`,
      )
  }
  if (!trace.some((o) => o.checkpoint === completed && o.value === true))
    return { kind: `pass` }
  for (const cut of [
    `initial reports`,
    ...expected.batches.map((_, i) => `burst ${i}`),
    `events`,
  ])
    if (!trace.some((o) => o.checkpoint === cut))
      return violation(
        `report observation completeness`,
        cut,
        `A completed report history omitted ${cut}`,
      )
  return trace.some(
    (o) => o.checkpoint === `reach` && o.value === burstState(h),
  )
    ? { kind: `pass` }
    : violation(
        `constructed reach`,
        completed,
        `Missing generated construction states: ${burstState(h)}`,
      )
}

export function registerReportBoundaryHistories(): void {
  oracleProperty({
    id: `query-db.refetch-accepted-report`,
    law: {
      statement: `An invalidation may follow write acceptance while application is held, but establishes no visible rows, applied settlement or partial window.`,
      authority: `ordered-pagination-contract-2026-11-30, Invalidation after acceptance; LoadSubsetFn applied settlement and live-query atomic window publication.`,
      limits: `Native static/function Query receivers, delayed commit acceptance, one optimistic payload hold, numeric ordered prefixes and exact Query refetch/invalidation. Early reporting is permitted, not required.`,
    },
    owns: [
      `src/query.ts#queryCollectionOptions`,
      `src/query-sync.ts`,
      `src/query-extensions.ts`,
    ],
    histories: {
      arbitrary: acceptedHistory,
      runs: 25,
      fixedSeeds: [20261130],
      states: routes.map(acceptedState),
      constructed: routes.map((route) => ({
        name: acceptedState(route),
        enters: [acceptedState(route)],
        build: (base: AcceptedHistory): AcceptedHistory => ({
          ...base,
          ...route,
        }),
      })),
    },
    model: acceptedModel,
    driver: driveAccepted,
    check: checkAccepted,
    calibrations: [
      {
        name: `rejects reporting before acceptance`,
        history: { constructed: acceptedState(routes[0]!) },
        law: `report after acceptance`,
        corrupt: (trace) =>
          trace.map((o) =>
            o.checkpoint === `report calls`
              ? {
                  ...o,
                  value: [
                    {
                      ...(trace.find(
                        (x) => x.checkpoint === `before acceptance`,
                      )!.value as Timing),
                      accepted: 0,
                    },
                  ],
                }
              : o,
          ),
      },
      {
        name: `rejects receipt fulfillment while application is held`,
        history: { constructed: acceptedState(routes[0]!) },
        law: `applied settlement`,
        corrupt: (trace) =>
          trace.map((o) =>
            o.checkpoint === `accepted held`
              ? {
                  ...o,
                  value: {
                    ...(o.value as object),
                    delayed: { accepted: true, applied: true, relevant: true },
                  },
                }
              : o,
          ),
      },
      {
        name: `rejects fresh subset fulfillment while its application is held`,
        history: { constructed: acceptedState(routes[0]!) },
        law: `subset applied settlement`,
        corrupt: (trace) =>
          trace.map((o) =>
            o.checkpoint === `fresh load held`
              ? {
                  ...o,
                  value: { ...(o.value as object), outcome: `fulfilled` },
                }
              : o,
          ),
      },
      {
        name: `rejects partial publication during release`,
        history: { constructed: acceptedState(routes[0]!) },
        law: `coherent release publication`,
        corrupt: (trace) =>
          trace.map((o) =>
            o.checkpoint === `publications`
              ? {
                  ...o,
                  value: [
                    ...(o.value as Array<Timing>),
                    {
                      ...(trace.find((x) => x.checkpoint === `accepted held`)!
                        .value as Timing),
                      phase: `release`,
                      window: [],
                    },
                  ],
                }
              : o,
          ),
      },
      {
        name: `rejects publication while application is held`,
        history: { constructed: acceptedState(routes[0]!) },
        law: `held publication`,
        corrupt: (trace) =>
          trace.map((o) =>
            o.checkpoint === `report calls`
              ? {
                  ...o,
                  value: [
                    {
                      ...(trace.find((x) => x.checkpoint === `accepted held`)!
                        .value as Timing),
                      window: [],
                    },
                  ],
                }
              : o,
          ),
      },
      ...routes.map((route) => ({
        name: `rejects omitted generated acceptance state: ${acceptedState(route)}`,
        history: { constructed: acceptedState(route) },
        law: `constructed reach`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter((o) => o.checkpoint !== `reach`),
      })),
    ],
    timeout: 120_000,
  })
  oracleProperty({
    id: `query-db.refetch-report-turns`,
    law: {
      statement: `Complete qualifying replies received while one notification is queued coalesce, while later replies may report again in the same public action. A missing served prefix must be reported.`,
      authority: `ordered-pagination-contract-2026-11-30, Per-turn coalescing; LoadSubsetFn whole-prefix-or-report law.`,
      limits: `Native static/function Query receivers, two to four numeric scopes with overlapping finite prefixes, synchronous complete reply bursts separated by notification cuts, one selected public refetch/invalidation; no arbitrary latency or live-query repair-work claim.`,
    },
    owns: [
      `src/query.ts#queryCollectionOptions`,
      `src/query-sync.ts`,
      `src/query-extensions.ts`,
    ],
    histories: {
      arbitrary: burstHistory,
      runs: 25,
      fixedSeeds: [20261130],
      states: burstRoutes.map(burstState),
      constructed: burstRoutes.map((route) => ({
        name: burstState(route),
        enters: [burstState(route)],
        build: (base: BurstHistory): BurstHistory => ({ ...base, ...route }),
      })),
    },
    model: burstModel,
    driver: driveBursts,
    check: checkBursts,
    calibrations: [
      {
        name: `rejects two notifications from one queued burst`,
        history: { constructed: burstState(burstRoutes[0]!) },
        law: `one report per queued burst`,
        corrupt: (trace) =>
          trace.map((o) => {
            if (o.checkpoint !== `events`) return o
            const events = o.value as Array<BurstEvent>
            // A correct adapter could keep the prefix whole and report none.
            // The wrong-answer control needs actual accepted replies, not a
            // particular baseline reporting policy.
            const first: BurstEvent = {
              batch: 0,
              acceptedGroups: (
                trace.find((x) => x.checkpoint === `burst 0`)!.value as BurstCut
              ).acceptedGroups,
            }
            return { ...o, value: [first, first, ...events.slice(1)] }
          }),
      },
      {
        name: `rejects a missing-prefix burst without a report`,
        history: { constructed: burstState(burstRoutes[0]!) },
        law: `served prefix whole or reported`,
        corrupt: (trace) =>
          trace.map((o) =>
            o.checkpoint === `burst 0`
              ? {
                  ...o,
                  value: { ...(o.value as object), reports: 0, source: [] },
                }
              : o,
          ),
      },
      ...burstRoutes.map((route) => ({
        name: `rejects omitted generated burst state: ${burstState(route)}`,
        history: { constructed: burstState(route) },
        law: `constructed reach`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter((o) => o.checkpoint !== `reach`),
      })),
    ],
    timeout: 120_000,
  })
}
