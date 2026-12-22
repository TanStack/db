/**
 * This oracle owns a live query's ordered window after overlapping
 * `setWindow` moves and a bounded replacement, checked on the public rows and
 * window after each move settles. Its registration in
 * `ordered-work-oracle.property.test.ts` names the owned code:
 * `ordered-source-loader.ts`, `collection-config-builder.ts`,
 * `subscription.ts` and `ordered-snapshots.ts`.
 *
 * ```ts
 * live.preload()                                // → the first two rows of a full sort of the provider rows
 * live.utils.setWindow({ offset: 0, limit: 2 }) // → the first two rows of a full sort of current provider truth, once it and an earlier wider move settle
 * live.utils.setWindow({ offset: 0, limit: 3 }) // → the first three rows of a full sort of current provider truth, even when an older cursor succeeded after the replacement
 * ```
 *
 * A finite cursor's success after a bounded replacement cannot advance that
 * replacement's established boundary. This extends the ordered-work owner with
 * overlapping public moves and an unseen provider row that moves before the old
 * cursor. The existing pagination full-sort model supplies all window answers.
 * Authority: ARCHITECTURE.md, Ordered requests, continuation, and recovery and
 * Atomic window publication. Source completeness is an adapter premise.
 *
 * The provider ledger is remote truth; the Collection contains supplied rows.
 * An update to an unacquired row need not install that row. Loaded updates arrive
 * atomically. Each actual request receives its complete scope, commits before
 * fulfillment, and retains cached rows on unload. This adapter uses the cursor;
 * its accompanying offset is an alternative transport, not a second filter.
 *
 * A grow holds one cursor request; a later shrink chooses the replacement width.
 * After a complete bounded prefix and tie, the old cursor answers truthfully.
 * Both moves settle before a final enlargement is compared with full sorting.
 * Actual signals, replies, receipts and public windows establish reach. A missing
 * premise or covering acquisition is a construction failure, not a mandate about
 * which lawful acquisition another correct implementation must choose.
 * Limits: one native indexed Collection, unique finite numeric ranks, widths2/3,
 * offset0, both directions and translated/spaced values/keys. No joins, replay,
 * optimistic state, provider paging cap, framework host or remote network.
 */
import { isDeepStrictEqual } from 'node:util'
import fc from 'fast-check'
import { createCollection } from '../../src/collection/index.js'
import { createLiveQueryCollection } from '../../src/query/live-query-collection.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { createDeferred } from '../../src/deferred.js'
import { oracleProperty } from '../oracle-config.js'
import { evaluateReferenceExpression } from '../reference-expression-oracle.js'
import { flushPromises, withOracleCleanup } from '../utils.js'
import { referenceWindowRows } from './pagination-model-oracle.js'
import type { Observation, Verdict } from '../oracle-config.js'
import type { BasicExpression } from '../../src/query/ir.js'
import type { LoadSubsetOptions, SyncConfig } from '../../src/types.js'
import type { PageRow } from './pagination-support.js'
import type { ReferenceExpression } from '../reference-expression-oracle.js'

const history = fc.record({
  direction: fc.constantFrom('asc' as const, 'desc' as const),
  firstId: fc.integer({ min: -40, max: 40 }),
  keySpacing: fc.integer({ min: 1, max: 4 }),
  translation: fc.integer({ min: -1000, max: 1000 }),
  spacing: fc.integer({ min: 1, max: 7 }),
})
type History = typeof history extends fc.Arbitrary<infer H> ? H : never
type Window = { offset: number; limit: number }
type Cut = {
  outcome: 'pending' | 'fulfilled' | 'rejected'
  settled?: number
  error?: unknown
}
type Scope = {
  where?: ReferenceExpression
  cursor?: ReferenceExpression
  ordered: boolean
  rankOrder: boolean
  limit?: number
  offset?: number
}
type Answer = {
  id: number
  scope: Scope
  entered: number
  hasSignal: boolean
  aborted?: number
  unloaded?: number
  remote?: Array<PageRow>
  rows?: Array<PageRow>
  applied?: number
  fulfilled?: number
  liveAfterReceipt?: boolean
}
type Trace = {
  answers: Array<Answer>
  q?: number
  initial?: { rows: Array<PageRow>; window?: Window }
  update?: {
    writes: Array<number>
    commits: number
    applied: number
    installed: Array<PageRow>
    remote: Array<PageRow>
  }
  repair?: {
    at: number
    qLive: boolean
    growPending: boolean
    shrinkPending: boolean
    prefix: number
    tie: number
    installed: Array<number>
    pending: Array<number>
  }
  reply?: { qLive: boolean; at: number }
  shrink?: {
    at: number
    grow: Cut
    shrink: Cut
    rows: Array<PageRow>
    window?: Window
    installed: Array<number>
    pending: Array<number>
  }
  final?: {
    outcome: Cut['outcome']
    rows: Array<PageRow>
    window?: Window
    pending: Array<number>
  }
}
const narrow = { offset: 0, limit: 2 }
const wide = { offset: 0, limit: 3 }
function plan(h: History) {
  const sign = h.direction === 'asc' ? 1 : -1
  const row = (i: number, rank: number): PageRow => ({
    id: h.firstId + i * h.keySpacing,
    rank: h.translation + sign * h.spacing * rank,
  })
  return {
    initial: [row(0, 100), row(1, 200), row(2, 250), row(3, 300)],
    current: [row(0, 1), row(1, 2), row(2, 250), row(3, 3)],
  }
}
function model(h: History) {
  const p = plan(h)
  return {
    initial: referenceWindowRows(p.initial, h.direction, narrow),
    shrink: referenceWindowRows(p.current, h.direction, narrow),
    final: referenceWindowRows(p.current, h.direction, wide),
  }
}
const cuts = [
  'initial settled',
  'atomic loaded update',
  'replacement while cursor held',
  'truthful old cursor reply',
  'retained stale rows',
  'older grow follows shrink',
  'final enlargement settled',
] as const
const state = (h: Pick<History, 'direction'>, cut: (typeof cuts)[number]) =>
  `${h.direction}: ${cut}`
const constructions = (['asc', 'desc'] as const).map((direction) => ({
  direction,
  name: `${direction} stale cursor after replacement`,
  enters: cuts.map((cut) => state({ direction }, cut)),
  build: (base: History): History => ({ ...base, direction }),
}))
// Preserve supported request operands as plain data, without IR prototypes or
// lexical allocation metadata. Those identities do not affect this adapter's
// unqualified numeric predicate semantics. Unsupported constants fail the fixture.
function project(expression: BasicExpression): ReferenceExpression {
  if (expression.type === 'ref')
    return { type: 'ref', path: [...expression.path] }
  if (expression.type === 'val') {
    const value: unknown = expression.value
    if (
      value == null ||
      ['number', 'boolean', 'string', 'undefined'].includes(typeof value)
    )
      return { type: 'val', value }
    throw new Error('Unsupported stale-cursor request constant')
  }
  return {
    type: 'func',
    name: expression.name,
    args: expression.args.map(project),
  }
}
function matches(scope: Scope, row: PageRow): boolean {
  return (
    (!scope.where || evaluateReferenceExpression(scope.where, row) === true) &&
    (!scope.cursor || evaluateReferenceExpression(scope.cursor, row) === true)
  )
}

// Receiving premises come from adapter/public data, without reading the loader's
// generation, work slot, boundary or acquisition map. The scope check independently
// applies the existing full-sort model to each recorded response's remote truth.
function reached(h: History, t: Trace): Array<(typeof cuts)[number]> {
  const p = plan(h)
  const truth = model(h)
  const q = t.answers.find(({ id }) => id === t.q)
  const gap = p.current[3]!.id
  const scopeComplete = t.answers.every((a) => {
    if (a.fulfilled === undefined) return true
    if (!a.rows || !a.remote) return false
    const offset = a.scope.cursor ? 0 : (a.scope.offset ?? 0)
    const expected = referenceWindowRows(
      a.remote.filter((row) => matches(a.scope, row)),
      h.direction,
      { offset, limit: a.scope.limit ?? a.remote.length },
    )
    return (
      (!a.scope.ordered || a.scope.rankOrder) &&
      a.liveAfterReceipt === true &&
      a.applied !== undefined &&
      a.applied < a.fulfilled &&
      isDeepStrictEqual(a.rows, expected)
    )
  })
  const beforeFinal = t.answers.filter((a) => a.entered < (t.shrink?.at ?? 0))
  const noCover = beforeFinal.every(
    (a) =>
      (a.scope.ordered || a.scope.where !== undefined) &&
      !a.rows?.some(({ id }) => id === gap),
  )
  const answer =
    q &&
    q.rows &&
    q.hasSignal &&
    q.fulfilled !== undefined &&
    q.applied !== undefined &&
    q.scope.cursor !== undefined &&
    q.scope.limit === 1 &&
    t.reply?.qLive === true &&
    q.liveAfterReceipt === true &&
    q.applied < q.fulfilled &&
    isDeepStrictEqual(q.rows, [p.current[2]]) &&
    scopeComplete
  const prefix = t.answers.find((a) => a.id === t.repair?.prefix)
  const tie = t.answers.find((a) => a.id === t.repair?.tie)
  const repair =
    t.repair &&
    t.update &&
    q &&
    prefix &&
    tie &&
    t.repair.qLive &&
    t.repair.growPending &&
    t.repair.shrinkPending &&
    t.repair.pending.length === 0 &&
    noCover &&
    q.entered < prefix.entered &&
    prefix.fulfilled !== undefined &&
    tie.fulfilled !== undefined &&
    t.update.applied < prefix.fulfilled &&
    prefix.fulfilled < t.repair.at &&
    tie.fulfilled < t.repair.at &&
    (q.aborted === undefined || q.aborted > t.repair.at) &&
    (q.fulfilled === undefined || q.fulfilled > t.repair.at) &&
    isDeepStrictEqual(prefix.rows, truth.shrink) &&
    tie.rows?.some(({ id }) => id === p.current[1]!.id) &&
    !t.repair.installed.includes(gap)
  const loaded = p.current.slice(0, 2)
  const grow = t.shrink?.grow
  const shrink = t.shrink?.shrink
  return [
    ...(t.initial && isDeepStrictEqual(t.initial.window, narrow)
      ? ['initial settled' as const]
      : []),
    ...(t.update?.commits === 1 &&
    isDeepStrictEqual(
      t.update.writes,
      loaded.map(({ id }) => id),
    ) &&
    isDeepStrictEqual(t.update.remote, p.current) &&
    loaded.every((row) =>
      t.update!.installed.some(
        (value) => value.id === row.id && value.rank === row.rank,
      ),
    ) &&
    !t.update.installed.some(({ id }) => id === gap)
      ? ['atomic loaded update' as const]
      : []),
    ...(repair ? ['replacement while cursor held' as const] : []),
    ...(answer ? ['truthful old cursor reply' as const] : []),
    ...(q?.unloaded !== undefined &&
    q.fulfilled !== undefined &&
    q.aborted !== undefined &&
    q.fulfilled < q.aborted &&
    q.aborted <= q.unloaded &&
    t.shrink?.installed.includes(p.current[2]!.id) &&
    !t.shrink.installed.includes(gap)
      ? ['retained stale rows' as const]
      : []),
    ...(grow?.outcome === 'fulfilled' &&
    shrink?.outcome === 'fulfilled' &&
    t.shrink?.pending.length === 0 &&
    grow.settled !== undefined &&
    shrink.settled !== undefined &&
    q?.fulfilled !== undefined &&
    grow.settled >= shrink.settled &&
    shrink.settled > q.fulfilled &&
    isDeepStrictEqual(t.shrink.window, narrow)
      ? ['older grow follows shrink' as const]
      : []),
    ...(t.final?.outcome === 'fulfilled' &&
    t.final.pending.length === 0 &&
    isDeepStrictEqual(t.final.window, wide)
      ? ['final enlargement settled' as const]
      : []),
  ]
}

// Freeze the observations before cleanup. Later abort/unload callbacks can still
// run, but cannot rewrite the chronology or the public cut being judged.
function copyTrace(t: Trace): Trace {
  return {
    ...t,
    answers: t.answers.map((a) => ({
      ...a,
      rows: a.rows?.map((row) => ({ ...row })),
      remote: a.remote?.map((row) => ({ ...row })),
    })),
    update: t.update && {
      ...t.update,
      writes: [...t.update.writes],
      installed: [...t.update.installed],
      remote: [...t.update.remote],
    },
    repair: t.repair && {
      ...t.repair,
      installed: [...t.repair.installed],
      pending: [...t.repair.pending],
    },
    reply: t.reply && { ...t.reply },
    shrink: t.shrink && {
      ...t.shrink,
      grow: { ...t.shrink.grow },
      shrink: { ...t.shrink.shrink },
      rows: [...t.shrink.rows],
      installed: [...t.shrink.installed],
      pending: [...t.shrink.pending],
    },
    final: t.final && {
      ...t.final,
      rows: [...t.final.rows],
      pending: [...t.final.pending],
    },
  }
}
function corruptTrace(
  observations: ReadonlyArray<Observation>,
  edit: (trace: Trace) => void,
): Array<Observation> {
  return observations.map((observation) => {
    if (observation.checkpoint !== 'receiving trace') return observation
    const trace = copyTrace(observation.value as Trace)
    edit(trace)
    return { ...observation, value: trace }
  })
}
let sequence = 0
async function drive(
  h: History,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const p = plan(h)
  let remote = p.initial.map((row) => ({ ...row }))
  let clock = 0
  let holdingCursor = false
  const trace: Trace = { answers: [] }
  const requests: Array<{
    fact: Answer
    options: LoadSubsetOptions
    result: ReturnType<typeof createDeferred<void>>
  }> = []
  const operations: Array<Promise<unknown>> = []
  let sync!: Parameters<SyncConfig<PageRow, number>['sync']>[0]
  const watch = (result: true | Promise<unknown>): Cut => {
    const cut: Cut = { outcome: result === true ? 'fulfilled' : 'pending' }
    if (result === true) cut.settled = ++clock
    else {
      operations.push(result)
      void result.then(
        () => {
          cut.outcome = 'fulfilled'
          cut.settled = ++clock
        },
        (error: unknown) => {
          cut.outcome = 'rejected'
          cut.settled = ++clock
          cut.error = error
        },
      )
    }
    return cut
  }
  const source = createCollection<PageRow, number>({
    id: `stale-cursor-window-${sequence++}`,
    getKey: (row) => row.id,
    syncMode: 'on-demand',
    autoIndex: 'eager',
    defaultIndexType: BTreeIndex,
    sync: {
      sync(syncOperations) {
        sync = syncOperations
        syncOperations.markReady()
        return {
          loadSubset(options) {
            const order = options.orderBy?.[0]
            const fact: Answer = {
              id: requests.length,
              entered: ++clock,
              hasSignal: options.signal !== undefined,
              scope: {
                where: options.where && project(options.where),
                cursor: options.cursor && project(options.cursor.whereFrom),
                ordered: !!options.orderBy?.length,
                rankOrder:
                  options.orderBy?.length === 1 &&
                  order?.expression.type === 'ref' &&
                  order.expression.path.join('.') === 'rank' &&
                  order.compareOptions.direction === h.direction,
                limit: options.limit,
                offset: options.offset,
              },
            }
            const result = createDeferred<void>()
            requests.push({ fact, options, result })
            trace.answers.push(fact)
            if (holdingCursor && options.cursor && trace.q === undefined)
              trace.q = fact.id
            options.signal?.addEventListener(
              'abort',
              () => {
                fact.aborted = ++clock
              },
              { once: true },
            )
            return result.promise
          },
          unloadSubset(options) {
            const entry = requests.find(
              (request) => request.options === options,
            )
            if (entry) entry.fact.unloaded = ++clock
            // This selected adapter retains cache rows after releasing demand.
          },
        }
      },
    },
  })
  const live = createLiveQueryCollection({
    id: `stale-cursor-consumer-${sequence++}`,
    query: (q) =>
      q
        .from({ row: source })
        .orderBy(({ row }) => row.rank, h.direction)
        .limit(2)
        .select(({ row }) => ({ id: row.id, rank: row.rank })),
  })
  const visible = () => live.toArray.map(({ id, rank }) => ({ id, rank }))
  const installed = () => source.toArray.map(({ id }) => id)
  const pending = () =>
    requests
      .filter(
        ({ fact }) =>
          fact.id !== trace.q &&
          fact.fulfilled === undefined &&
          fact.aborted === undefined,
      )
      .map(({ fact }) => fact.id)
  const answer = async (entry: (typeof requests)[number]) => {
    const { fact, options, result } = entry
    if (options.signal?.aborted) {
      result.reject(
        new DOMException('Obsolete fixture acquisition', 'AbortError'),
      )
      return
    }
    fact.remote = remote.map((row) => ({ ...row }))
    // Provider mechanism sorts actual request scope, separately from the model.
    const rows = remote
      .filter(
        (row) =>
          (!options.where ||
            evaluateReferenceExpression(options.where, row) === true) &&
          (!options.cursor ||
            evaluateReferenceExpression(options.cursor.whereFrom, row) ===
              true),
      )
      .sort((a, b) =>
        h.direction === 'asc' ? a.rank - b.rank : b.rank - a.rank,
      )
    const offset = options.cursor ? 0 : (options.offset ?? 0)
    fact.rows = rows
      .slice(
        offset,
        options.limit === undefined ? undefined : offset + options.limit,
      )
      .map((row) => ({ ...row }))
    const changes = fact.rows.filter(
      (row) => source.get(row.id)?.rank !== row.rank,
    )
    if (changes.length) {
      sync.begin()
      for (const row of changes)
        sync.write({
          type: source.has(row.id) ? 'update' : 'insert',
          value: { ...row },
        })
      const receipt = sync.commit(options.signal)
      if (receipt !== true) await receipt
    }
    fact.applied = ++clock
    fact.liveAfterReceipt = !options.signal?.aborted
    if (options.signal?.aborted) {
      result.reject(
        new DOMException('Canceled after application', 'AbortError'),
      )
      return
    }
    fact.fulfilled = ++clock
    result.resolve(undefined)
  }
  // This cap protects fixture scheduling; it states no production-turn law.
  // Missing the actual receiving cut is reported as construction/reach loss.
  const pump = async (done: () => boolean) => {
    for (let turn = 0; turn < 80; turn++) {
      await flushPromises()
      if (done()) return true
      const next = requests.find(
        ({ fact }) =>
          fact.fulfilled === undefined &&
          fact.id !== trace.q &&
          fact.aborted === undefined,
      )
      if (next) await answer(next)
    }
    return done()
  }
  const schedule = async () => {
    const initial = watch(live.preload())
    if (!(await pump(() => initial.outcome !== 'pending'))) return
    if (initial.outcome === 'rejected') throw initial.error
    trace.initial = { rows: visible(), window: live.utils.getWindow() }
    observe('initial public window', {
      ...trace.initial,
      rows: [...trace.initial.rows],
    })
    holdingCursor = true
    const grow = watch(live.utils.setWindow(wide))
    await flushPromises()
    if (trace.q === undefined) return
    const shrink = watch(live.utils.setWindow(narrow))
    holdingCursor = false
    remote = p.current.map((row) => ({ ...row }))
    sync.begin()
    for (const row of remote.slice(0, 2))
      sync.write({ type: 'update', value: { ...row } })
    const receipt = sync.commit()
    if (receipt !== true) await receipt
    trace.update = {
      commits: 1,
      writes: remote.slice(0, 2).map(({ id }) => id),
      applied: ++clock,
      installed: source.toArray.map(({ id, rank }) => ({ id, rank })),
      remote: remote.map((row) => ({ ...row })),
    }
    const repairEntries = () => {
      const q = requests[trace.q!]!
      const prefix = requests.find(
        ({ fact, options }) =>
          fact.entered > q.fact.entered &&
          options.refetch === true &&
          options.orderBy?.length &&
          !options.cursor &&
          options.limit === 2,
      )
      const tie =
        prefix &&
        requests.find(
          ({ fact, options }) =>
            fact.entered > prefix.fact.entered &&
            options.refetch === true &&
            !options.orderBy &&
            options.where &&
            matches(fact.scope, p.current[1]!) &&
            !matches(fact.scope, p.current[0]!),
        )
      return { prefix, tie }
    }
    if (
      !(await pump(() => {
        const r = repairEntries()
        return (
          r.prefix?.fact.fulfilled !== undefined &&
          r.tie?.fact.fulfilled !== undefined
        )
      }))
    )
      return
    await flushPromises()
    const q = requests[trace.q]!
    const r = repairEntries()
    trace.repair = {
      at: ++clock,
      qLive: !q.options.signal?.aborted && q.fact.fulfilled === undefined,
      growPending: grow.outcome === 'pending',
      shrinkPending: shrink.outcome === 'pending',
      prefix: r.prefix!.fact.id,
      tie: r.tie!.fact.id,
      installed: installed(),
      pending: pending(),
    }
    trace.reply = { at: ++clock, qLive: !q.options.signal?.aborted }
    await answer(q)
    if (
      !(await pump(
        () => grow.outcome !== 'pending' && shrink.outcome !== 'pending',
      ))
    )
      return
    if (grow.outcome === 'rejected') throw grow.error
    if (shrink.outcome === 'rejected') throw shrink.error
    trace.shrink = {
      at: ++clock,
      grow: { ...grow },
      shrink: { ...shrink },
      rows: visible(),
      window: live.utils.getWindow(),
      installed: installed(),
      pending: pending(),
    }
    observe('shrink public window', {
      ...trace.shrink,
      rows: [...trace.shrink.rows],
    })
    const final = watch(live.utils.setWindow(wide))
    if (!(await pump(() => final.outcome !== 'pending'))) return
    if (final.outcome === 'rejected') throw final.error
    trace.final = {
      outcome: final.outcome,
      rows: visible(),
      window: live.utils.getWindow(),
      pending: pending(),
    }
    observe('final public window', {
      ...trace.final,
      rows: [...trace.final.rows],
    })
  }
  await withOracleCleanup(async () => {
    await schedule()
    const frozen = copyTrace(trace)
    observe('receiving trace', frozen)
    for (const cut of reached(h, frozen)) observe('reach', state(h, cut))
  }, [
    () => {
      // Start native invalidation before releasing adapter holds, without
      // waiting for that cleanup promise while transports are still held.
      try {
        return live.cleanup()
      } finally {
        for (const entry of requests)
          if (entry.fact.fulfilled === undefined)
            entry.result.reject(
              new DOMException('History cleanup', 'AbortError'),
            )
      }
    },
    () => source.cleanup(),
    () => Promise.allSettled(operations),
  ])
}
function check(
  h: History,
  observations: ReadonlyArray<Observation>,
  expected: ReturnType<typeof model>,
): Verdict {
  // Judge every available successful public cut before demanding a later
  // construction. A later driver/observer/cleanup failure must not erase a
  // completed-window violation already recorded under its exact checkpoint.
  for (const cut of ['initial', 'shrink', 'final'] as const) {
    const checkpoint = `${cut} public window`
    const publicCut = observations.find(
      (observation) => observation.checkpoint === checkpoint,
    )?.value as { rows: Array<PageRow>; window?: Window } | undefined
    const window = cut === 'final' ? wide : narrow
    if (
      publicCut &&
      (!isDeepStrictEqual(publicCut.rows, expected[cut]) ||
        !isDeepStrictEqual(publicCut.window, window))
    )
      return {
        kind: 'violation',
        law: 'complete ordered window',
        checkpoint,
        difference: `Expected ${JSON.stringify(expected[cut])}, observed ${JSON.stringify(publicCut)}`,
      }
  }
  const trace = observations.find(
    ({ checkpoint }) => checkpoint === 'receiving trace',
  )?.value as Trace | undefined
  const actual = trace && reached(h, trace)
  const missing = cuts.filter(
    (cut) =>
      !actual?.includes(cut) ||
      !observations.some(
        ({ checkpoint, value }) =>
          checkpoint === 'reach' && value === state(h, cut),
      ),
  )
  for (const cut of ['initial', 'shrink', 'final'] as const)
    if (
      !observations.some(
        ({ checkpoint }) => checkpoint === `${cut} public window`,
      )
    )
      return {
        kind: 'violation',
        law: 'constructed reach',
        checkpoint: 'stale cursor receiving premises',
        difference: `Missing ${cut} public window`,
      }
  if (missing.length)
    return {
      kind: 'violation',
      law: 'constructed reach',
      checkpoint: 'stale cursor receiving premises',
      difference: `Missing ${missing.join(', ')}`,
    }
  return { kind: 'pass' }
}

// Premise corruptions keep reach labels intact. The same check must reconstruct
// the missing actual fact; merely trusting a label cannot pass these controls.
const premiseCorruptions: ReadonlyArray<readonly [string, (t: Trace) => void]> =
  [
    [
      'split loaded commits',
      (t) => {
        if (t.update) t.update.commits = 2
      },
    ],
    [
      'cursor aborted during repair',
      (t) => {
        if (t.repair) t.repair.qLive = false
      },
    ],
    [
      'cursor aborted before answer',
      (t) => {
        if (t.reply) t.reply.qLive = false
      },
    ],
    [
      'cursor has no native signal',
      (t) => {
        const q = t.answers.find((a) => a.id === t.q)
        if (q) q.hasSignal = false
      },
    ],
    [
      'reply fulfilled before application',
      (t) => {
        const q = t.answers.find((a) => a.id === t.q)
        if (q?.fulfilled !== undefined) q.applied = q.fulfilled + 1
      },
    ],
    [
      'covering full-source acquisition',
      (t) => {
        const prefix = t.answers.find((a) => a.id === t.repair?.prefix)
        if (prefix)
          prefix.scope = { ...prefix.scope, ordered: false, where: undefined }
      },
    ],
    [
      'unseen row installed before reply',
      (t) => {
        const gap = t.update?.remote[3]?.id
        if (gap !== undefined && t.repair) t.repair.installed.push(gap)
      },
    ],
    [
      'abort chronology after unload',
      (t) => {
        const q = t.answers.find((a) => a.id === t.q)
        if (q?.unloaded !== undefined) q.aborted = q.unloaded + 1
      },
    ],
    [
      'unfinished extra repair response',
      (t) => {
        if (t.repair) t.repair.pending.push(-1)
      },
    ],
    [
      'unfinished extra shrink response',
      (t) => {
        if (t.shrink) t.shrink.pending.push(-1)
      },
    ],
    [
      'unfinished extra final response',
      (t) => {
        if (t.final) t.final.pending.push(-1)
      },
    ],
    [
      'stale demand not unloaded',
      (t) => {
        const q = t.answers.find((a) => a.id === t.q)
        if (q) delete q.unloaded
      },
    ],
    [
      'earlier grow still pending',
      (t) => {
        if (t.shrink) t.shrink.grow.outcome = 'pending'
      },
    ],
    [
      'final move still pending',
      (t) => {
        if (t.final) t.final.outcome = 'pending'
      },
    ],
  ]
export function registerStaleCursorWindowHistories(options: {
  owns: ReadonlyArray<string>
}): void {
  oracleProperty({
    id: 'ordered-work.stale-cursor-after-replacement',
    law: {
      statement:
        'After overlapping window moves and a bounded replacement, a later completed window equals full sorting of current provider truth even when an older cursor succeeds afterward.',
      authority:
        'ARCHITECTURE.md Ordered requests, continuation, and recovery; Atomic window publication; pagination-model-oracle.ts referenceWindowRows.',
      limits:
        'Native indexed direct Collection, finite unique numeric ranks, widths2/3 at offset0, both directions, one held cursor and one atomic loaded-rank update with one remote-only unseen rank move. Cursor transport, retain-on-unload, complete applied replies. No provider network, framework, joins, replay, optimistic state or bounded-exhaustiveness claim.',
    },
    owns: options.owns,
    histories: {
      arbitrary: history,
      runs: 8,
      fixedSeeds: [20261204],
      states: constructions.flatMap(({ enters }) => enters),
      constructed: constructions,
      bases: 5,
    },
    model,
    driver: drive,
    check,
    calibrations: constructions.flatMap(({ name, direction }) => [
      ...cuts.map((cut) => ({
        name: `rejects missing ${cut} in ${name}`,
        history: { constructed: name },
        law: 'constructed reach',
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.filter(
            ({ checkpoint, value }) =>
              checkpoint !== 'reach' || value !== state({ direction }, cut),
          ),
      })),
      ...premiseCorruptions.map(([label, edit]) => ({
        name: `rejects ${label} in ${name}`,
        history: { constructed: name },
        law: 'constructed reach',
        corrupt: (observations: ReadonlyArray<Observation>) =>
          corruptTrace(observations, edit),
      })),
      {
        name: `rejects wrong final public rows in ${name}`,
        history: { constructed: name },
        law: 'complete ordered window',
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.map((observation) =>
            observation.checkpoint === 'final public window'
              ? { ...observation, value: { rows: [], window: wide } }
              : observation,
          ),
      },
    ]),
    timeout: 30_000,
  })
}

// Shared entry points for ordinary failure-fidelity controls; no registration.
export {
  model as staleCursorWindowModel,
  drive as receiveStaleCursorWindow,
  check as checkStaleCursorWindow,
}
export type { History as StaleCursorWindowHistory }
