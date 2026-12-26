/**
 * This shared oracle owns the ordered window's promise when an authoritative
 * change moves a row's sort column, checked on the live query's `toArray`
 * during and after reacquisition. Each receiver passes the owned code: the
 * core receiver in `pagination-oracle.property.test.ts` owns
 * `OrderedSourceLoader.onSourceChanges` and `src/query/compiler/order-by.ts`;
 * the Query receiver owns `queryCollectionOptions`, `src/query-sync.ts` and
 * `src/query-extensions.ts`.
 *
 * ```ts
 * createLiveQueryCollection((q) => q.from({ row }).orderBy(rank).orderBy(tie).orderBy(id).limit(width))
 * sync.write({ type: 'update', value: { ...row, tie } })
 *   // → while reacquisition is pending, toArray keeps the settled window
 *   // → once it completes, toArray equals the full recomputation
 *   // → repair reads finite ordered pages and exact leading ties, never the full source
 * ```
 *
 * Law: an authoritative change to any authored source sort column
 * invalidates incomplete finite coverage when an unseen row may enter the
 * ordered window. During its asynchronous reacquisition, public observations
 * retain the settled window; after completion they equal full recomputation.
 *
 * Authority: pagination's orderBy/limit value law, live ARCHITECTURE's Atomic
 * window publication, and the November 25 maintainer decision permitting
 * bounded repair for any sort-column change when the correct window needs it.
 * The November 30 homogeneous-domain decision preserves this permission when
 * needed, without requiring a fetch for an already acquired leading tie.
 *
 * Histories use all-number or all-string leading columns, a mutable numeric
 * secondary field, explicit unique numeric IDs, both directions for each sort
 * column, lexical collation, widths1–3, eager/off indexing, and exact controlled
 * cursor-aware providers. Source core, native core, and native Query static/
 * function-key receivers share this model, grammar, driver and comparison.
 * These direct, unfiltered windows have a sufficient finite provider prefix.
 * Repair may read finite ordered pages and exact leading ties, but cannot
 * replace that available path with a full-source read. This bounds request
 * forms, not transfer volume or latency. No optimistic, framework, arbitrary
 * value-domain or remote implicit-key order claim is made.
 * Original secondary-only histories remain. A distinct followup moves their
 * whole leading group beyond an unacquired strict-leading tail. Its measured
 * held-delivery state preserves the asynchronous repair witness when lookahead
 * has already acquired the secondary-only replacement. Neither history forces
 * a request for an already owned replacement.
 */
import { isDeepStrictEqual } from 'node:util'
import fc from 'fast-check'
import { oracleProperty } from '../oracle-config.js'
import { createCollection } from '../../src/collection/index.js'
import { createLiveQueryCollection } from '../../src/query/live-query-collection.js'
import { BasicIndex } from '../../src/indexes/basic-index.js'
import { referenceWindowRows } from './pagination-model-oracle.js'
import type { Calibration, Observation, Verdict } from '@tanstack/oracles'
import type { LoadSubsetOptions, SyncConfig } from '../../src/types.js'
import type { BasicExpression, OrderBy } from '../../src/query/ir.js'

export type Row = { id: number; rank: number | string; tie: number }
export type Receiver =
  | 'source-core'
  | 'native-core'
  | 'native-query-static'
  | 'native-query-function'
export type History = {
  receiver: Receiver
  direction: 'asc' | 'desc'
  secondaryDirection: 'asc' | 'desc'
  textFirst: boolean
  autoIndex: 'eager' | 'off'
  width: number
  digit: number
  tieBase: number
  tieStep: number
  ids: Array<number>
  alias: 'row' | 'item'
  followup: 'none' | 'leading-group move'
}
export const receivers: Array<Receiver> = [
  'source-core',
  'native-core',
  'native-query-static',
  'native-query-function',
]
export const history = fc.record({
  receiver: fc.noShrink(fc.constantFrom(...receivers)),
  direction: fc.noShrink(fc.constantFrom('asc' as const, 'desc' as const)),
  secondaryDirection: fc.noShrink(
    fc.constantFrom('asc' as const, 'desc' as const),
  ),
  textFirst: fc.noShrink(fc.boolean()),
  autoIndex: fc.noShrink(fc.constantFrom('eager' as const, 'off' as const)),
  width: fc.integer({ min: 1, max: 3 }),
  digit: fc.integer({ min: 2, max: 7 }),
  tieBase: fc.integer({ min: -50, max: 50 }),
  tieStep: fc.integer({ min: 1, max: 10 }),
  ids: fc.uniqueArray(fc.integer({ min: -100, max: 100 }), {
    minLength: 6,
    maxLength: 6,
  }),
  alias: fc.constantFrom('row' as const, 'item' as const),
  followup: fc.constantFrom('none' as const, 'leading-group move' as const),
})

// The authored initial order is stable-prefix, A, B, C, tail. Every row but
// the tail shares one leading value, so completing that tie acquires B and C.
// Moving only A's secondary field behind C gives stable-prefix, B, C, A, tail
// without requiring another acquisition when that tie is already complete.
// The textFirst replay field selects the type of every rank, including the
// tail and later moved group. Digits2..7 keep all string values0..9, where
// lexical and numeric ordinal order agree in either direction. The separate
// leading-group move crosses the unacquired tail and retains actual held work.
export function rowsFor(h: History) {
  const secondarySign = h.secondaryDirection === 'asc' ? 1 : -1
  const tie = (ordinal: number) =>
    h.tieBase + ordinal * h.tieStep * secondarySign
  const value = (rank: number) => (h.textFirst ? String(rank) : rank)
  const firstKind = value(h.digit)
  const initial = Array.from({ length: h.width + 3 }, (_, ordinal): Row => ({
    id: h.ids[ordinal]!,
    rank:
      ordinal === h.width + 2
        ? value(h.digit + (h.direction === 'asc' ? 1 : -1))
        : firstKind,
    tie: tie(ordinal + (ordinal === h.width + 2 ? 1 : 0)),
  }))
  const changed = { ...initial[h.width - 1]!, tie: tie(h.width + 2) }
  const current = initial.map((row) => (row.id === changed.id ? changed : row))
  const finalOrder = [
    ...current.slice(0, h.width - 1),
    current[h.width]!,
    current[h.width + 1]!,
    changed,
    current[h.width + 2]!,
  ]
  // Moving the complete initial leading group beyond the strict-leading tail
  // leaves that tail first. This adjacent control still needs a missing fact
  // when a one-row lookahead already acquired the secondary replacement B.
  const tail = current.at(-1)!
  const movedGroup = current.slice(0, -1).map((row) => ({
    ...row,
    rank: value(h.digit + (h.direction === 'asc' ? 2 : -2)),
  }))
  const movedById = new Map(movedGroup.map((row) => [row.id, row]))
  const leadingOrder = [
    tail,
    ...finalOrder.slice(0, -1).map((row) => movedById.get(row.id)!),
  ]
  return {
    initial,
    current,
    finalOrder,
    changed,
    replacement: initial[h.width]!,
    movedGroup,
    leadingOrder,
    leadingReplacement: tail,
  }
}

// The existing pagination model receives authored ordinals, not primitive
// comparison results. This abstraction combines all three authored columns
// into a position. Production receives their original values and directions.
// Expected rows never use a production comparator, provider classifier, index,
// cursor builder or invalidation rule.
export function model(h: History) {
  const rows = rowsFor(h)
  const window = (ordered: ReadonlyArray<Row>) => {
    const originals = new Map(ordered.map((row) => [row.id, row]))
    return referenceWindowRows(
      ordered.map((row, ordinal) => ({ id: row.id, rank: ordinal })),
      'asc',
      { offset: 0, limit: h.width },
    ).map(({ id }) => originals.get(id)!)
  }
  return {
    initial: window(rows.initial),
    final: window(rows.finalOrder),
    prefix: rows.finalOrder.slice(0, h.width),
    leading: window(rows.leadingOrder),
    leadingPrefix: rows.leadingOrder.slice(0, h.width),
  }
}

// This independent native premise check is not the expected-window model. It
// checks all pairs/triples before and after the source write so generated
// values cannot smuggle a non-total full row order into a purported defect.
function authoredCompare(a: Row, b: Row, h: History) {
  const rank = a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0
  return (
    rank * (h.direction === 'asc' ? 1 : -1) ||
    (a.tie - b.tie) * (h.secondaryDirection === 'asc' ? 1 : -1) ||
    a.id - b.id
  )
}
export function legalHistory(h: History) {
  if (!history.canShrinkWithoutContext(h)) return false
  const rows = rowsFor(h)
  return [rows.initial, rows.finalOrder, rows.leadingOrder].every((ordered) =>
    ordered.every(
      (a, index) =>
        (index === 0 || authoredCompare(ordered[index - 1]!, a, h) < 0) &&
        authoredCompare(a, a, h) === 0 &&
        ordered.every(
          (b) =>
            Math.sign(authoredCompare(a, b, h)) ===
              -Math.sign(authoredCompare(b, a, h)) &&
            ordered.every(
              (c) =>
                !(
                  authoredCompare(a, b, h) <= 0 && authoredCompare(b, c, h) <= 0
                ) || authoredCompare(a, c, h) <= 0,
            ),
        ),
    ),
  )
}

// The controlled provider interprets actual IR request data. Equality is strict
// while relations use the public primitive relational semantics. Unknown IR
// rejects the fixture. Its interpreter is separate from the ordinal model.
function evaluate(expression: BasicExpression, row: Row): unknown {
  if (expression.type === 'val') return expression.value
  if (expression.type === 'ref') {
    const field = expression.path[0]
    if (
      expression.path.length !== 1 ||
      (field !== 'id' && field !== 'rank' && field !== 'tie')
    )
      throw new Error('Unsupported secondary-mutation provider reference')
    return row[field]
  }
  const args = expression.args.map((arg) => evaluate(arg, row))
  const [a, b] = args
  switch (expression.name) {
    case 'eq':
      return a == null || b == null ? null : a === b
    case 'isNull':
      return a === null
    case 'isUndefined':
      return a === undefined
    case 'not':
      return a == null ? null : !a
    case 'or':
      return args.some((arg) => arg === true)
        ? true
        : args.some((arg) => arg == null)
          ? null
          : false
    case 'and':
      return args.some((arg) => arg === false)
        ? false
        : args.some((arg) => arg == null)
          ? null
          : true
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      if (a == null || b == null) return null
      if (
        (typeof a !== 'number' && typeof a !== 'string') ||
        (typeof b !== 'number' && typeof b !== 'string')
      )
        throw new Error('Unsupported secondary-mutation provider operands')
      const order = a < b ? -1 : a > b ? 1 : 0
      return expression.name === 'gt'
        ? order > 0
        : expression.name === 'gte'
          ? order >= 0
          : expression.name === 'lt'
            ? order < 0
            : order <= 0
    }
    default:
      throw new Error(
        `Unsupported secondary-mutation provider expression ${expression.name}`,
      )
  }
}
function compareRequested(a: Row, b: Row, orderBy: OrderBy) {
  for (const term of orderBy) {
    const left = evaluate(term.expression, a),
      right = evaluate(term.expression, b)
    if (
      (typeof left !== 'number' && typeof left !== 'string') ||
      (typeof right !== 'number' && typeof right !== 'string')
    )
      throw new Error('Unsupported secondary-mutation provider order operands')
    const order = left < right ? -1 : left > right ? 1 : 0
    if (order) return order * (term.compareOptions.direction === 'asc' ? 1 : -1)
  }
  return 0
}
function expressionData(expression: BasicExpression): unknown {
  return expression.type === 'val'
    ? { type: 'val', value: expression.value }
    : expression.type === 'ref'
      ? { type: 'ref', path: [...expression.path] }
      : {
          type: 'func',
          name: expression.name,
          args: expression.args.map(expressionData),
        }
}

function requestData(options: LoadSubsetOptions) {
  return {
    where: options.where ? expressionData(options.where) : null,
    cursor: options.cursor
      ? { whereFrom: expressionData(options.cursor.whereFrom) }
      : null,
    orderBy:
      options.orderBy?.map((term) => ({
        expression: expressionData(term.expression),
        compareOptions: { ...term.compareOptions },
      })) ?? null,
    limit: options.limit,
    offset: options.offset,
  }
}
type RequestData = ReturnType<typeof requestData>

// The accepted bounded repair reads complete authored-order prefixes/pages
// and exact leading ties. This direct explicit-ID plan has neither a residual
// filter nor a join that could require the full source. A prefix already
// contains the complete top-N window even if installing it changes index
// eligibility. The request-form law follows the bounded-repair contract; it
// does not infer permission for a full read from production's index metadata.
function isBoundedRepairRequest(request: RequestData, h: History): boolean {
  if (request.orderBy !== null) {
    return (
      Number.isFinite(request.limit) &&
      request.limit! > 0 &&
      (request.offset === undefined ||
        (Number.isFinite(request.offset) && request.offset >= 0)) &&
      isDeepStrictEqual(
        request.orderBy.map((term) => ({
          expression: term.expression,
          direction: term.compareOptions.direction,
        })),
        [
          {
            expression: { type: 'ref', path: ['rank'] },
            direction: h.direction,
          },
          {
            expression: { type: 'ref', path: ['tie'] },
            direction: h.secondaryDirection,
          },
          { expression: { type: 'ref', path: ['id'] }, direction: 'asc' },
        ],
      )
    )
  }
  const where = request.where as {
    type?: string
    name?: string
    args?: Array<{ type?: string; value?: unknown }>
  } | null
  return (
    request.limit === undefined &&
    request.offset === undefined &&
    request.cursor === null &&
    where?.type === 'func' &&
    where.name === 'eq' &&
    where.args?.length === 2 &&
    where.args.some((argument, index, args) => {
      const other = args[1 - index]!
      return (
        isDeepStrictEqual(argument, { type: 'ref', path: ['rank'] }) &&
        other.type === 'val' &&
        (typeof other.value === 'number' || typeof other.value === 'string')
      )
    })
  )
}

type Snapshot = { rows: Array<Row>; source: Array<Row>; status: string }
export type Factory = (context: {
  id: string
  history: History
  answer: (options: LoadSubsetOptions) => Promise<Array<Row>>
}) => {
  receiver: Receiver
  functionKeyUsed: () => boolean
  preload: () => Promise<unknown>
  update: (rows: ReadonlyArray<Row>) => Promise<unknown>
  snapshot: () => Snapshot
  subscribe: (callback: () => void) => () => void
  cleanups: Array<() => unknown>
}
export const mutationState = (receiver: Receiver) =>
  `${receiver}: authoritative secondary-only source update applied`
export const leadingMoveState = (receiver: Receiver) =>
  `${receiver}: authoritative leading-group move applied`
export const heldState = (receiver: Receiver) =>
  `${receiver}: actual provider delivery held after the leading-group move`
export const states = receivers.flatMap((receiver) => [
  mutationState(receiver),
  leadingMoveState(receiver),
  heldState(receiver),
])

// Every route × direction pair × primitive kind × index mode retains its
// secondary-only construction and adds a separate leading-group followup.
// Thus the secondary update reaches at least32 times per receiver/campaign;
// the group move and actual held delivery each retain minimum16. IDs, width,
// alias and spacings remain generated. The old held-state premise (a missing B
// after the secondary-only update) is superseded by a missing strict-leading
// tail after the group move. Its original RED and measured GREEN remain
// historical evidence; no request is forced just to preserve that old premise.
// The maintainer approved this accounting change on November25. Fresh generated
// builder outputs pass the same measured-state check as normal constructions.
export const constructions = receivers.flatMap((receiver) =>
  (['asc', 'desc'] as const).flatMap((direction) =>
    (['asc', 'desc'] as const).flatMap((secondaryDirection) =>
      [false, true].flatMap((textFirst) =>
        (['eager', 'off'] as const).flatMap((autoIndex) =>
          (['none', 'leading-group move'] as const).map((followup) => ({
            name: `${receiver}, ${direction}/${secondaryDirection}, ${textFirst ? 'text' : 'number'} first, ${autoIndex}${followup === 'none' ? '' : ', leading-group move'}`,
            enters:
              followup === 'none'
                ? [mutationState(receiver)]
                : [
                    mutationState(receiver),
                    leadingMoveState(receiver),
                    heldState(receiver),
                  ],
            build: (base: History): History => ({
              ...base,
              receiver,
              direction,
              secondaryDirection,
              textFirst,
              autoIndex,
              followup,
              ids: [...base.ids],
            }),
          })),
        ),
      ),
    ),
  ),
)

const completed = 'secondary-mutation history completed'
const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
let sequence = 0

// Row delivery, not just transport settlement, waits behind the gate. The
// recorder is installed before the source mutation. Its gate-closed phase
// includes every public callback, immediate post-commit and held snapshots.
// A held request can finish only after the explicit release. With immediate
// in-memory providers, three quiet event turns after transport completion are
// the settled comparison cut; a live pending transport cannot satisfy it.
export async function drive(
  h: History,
  observe: (checkpoint: string, value: unknown) => void,
  factory: Factory,
) {
  observe('history inputs', h)
  if (!legalHistory(h))
    throw new Error(
      'Secondary-mutation grammar violated its total-row-order premise',
    )
  const rows = rowsFor(h)
  let backend = rows.initial
  let closeGate = false,
    gateReleased = false,
    phase: 'initial' | 'held' | 'released' = 'initial'
  let stage: 'secondary' | 'leading-group move' = 'secondary'
  let pending = 0,
    heldStarted = 0,
    heldDelivered = 0,
    activity = 0
  let release = () => {}
  let gate = Promise.resolve()
  const answers: Array<unknown> = []
  const answer = async (options: LoadSubsetOptions) => {
    const held = closeGate
    const issuedPhase = phase
    const issuedStage = stage
    const request = requestData(options)
    activity++
    pending++
    if (held) heldStarted++
    // Record immutable plain request data before the delivery gate, so a
    // forbidden broad read is visible even while its answer remains held.
    observe('provider request started', {
      receiver: h.receiver,
      held,
      pending,
      phase: issuedPhase,
      stage: issuedStage,
      request,
    })
    try {
      if (held) await gate
      let selected = backend.filter(
        (row) =>
          (!options.where || evaluate(options.where, row) === true) &&
          (!options.cursor || evaluate(options.cursor.whereFrom, row) === true),
      )
      if (options.orderBy?.length) {
        selected = [...selected].sort((a, b) =>
          compareRequested(a, b, options.orderBy!),
        )
      }
      // Finite demand stays finite even if production accidentally omits order.
      const offset = options.cursor ? 0 : (options.offset ?? 0)
      selected = selected.slice(
        offset,
        options.limit === undefined ? undefined : offset + options.limit,
      )
      if (held) heldDelivered++
      answers.push({
        held,
        issuedPhase,
        issuedStage,
        deliveredPhase: phase,
        ...request,
        rows: selected,
      })
      return selected.map((row) => ({ ...row }))
    } finally {
      pending--
      activity++
    }
  }
  const resource = factory({
    id: `secondary-mutation-${sequence++}`,
    history: h,
    answer,
  })
  const sample = (checkpoint: string) => {
    const snapshot = resource.snapshot()
    observe(checkpoint, {
      ...snapshot,
      phase,
      stage,
      receiver: resource.receiver,
      gateReleased,
      pending,
      heldStarted,
      heldDelivered,
    })
    return snapshot
  }
  let unsubscribe: (() => void) | undefined
  let primary: { error: unknown } | undefined
  const runMutation = async (
    before: Snapshot,
    replacement: Row,
    changedRows: ReadonlyArray<Row>,
    currentRows: Array<Row>,
  ) => {
    heldStarted = 0
    heldDelivered = 0
    gateReleased = false
    gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const missingReplacement = !before.source.some(
      (row) => row.id === replacement.id,
    )
    observe('finite-prefix premise', {
      stage,
      missingReplacement,
      replacementId: replacement.id,
    })
    backend = currentRows
    closeGate = true
    phase = 'held'
    // The backend changes the complete group. Its sync stream updates only
    // rows this partial source already holds; later acquisition supplies any
    // unseen member. The model does not derive its backend state from this set.
    const deliveredChanges = changedRows.filter((changed) =>
      before.source.some((row) => row.id === changed.id),
    )
    await resource.update(deliveredChanges.map((row) => ({ ...row })))
    const immediately = sample('immediate post mutation')
    if (
      resource.receiver === h.receiver &&
      resource.functionKeyUsed() === (h.receiver === 'native-query-function') &&
      deliveredChanges.length > 0 &&
      deliveredChanges.every((changed) =>
        immediately.source.some((row) => isDeepStrictEqual(row, changed)),
      )
    )
      observe(
        'reach',
        stage === 'secondary'
          ? mutationState(h.receiver)
          : leadingMoveState(h.receiver),
      )
    for (let index = 0; index < 3; index++) await turn()
    sample('held public snapshot')
    if (
      stage === 'leading-group move' &&
      missingReplacement &&
      heldStarted > 0 &&
      pending > 0 &&
      heldDelivered === 0
    )
      observe('reach', heldState(h.receiver))
    observe('held acquisition facts', {
      stage,
      missingReplacement,
      heldStarted,
      heldDelivered,
      pending,
      receiver: resource.receiver,
    })
    phase = 'released'
    closeGate = false
    gateReleased = true
    release()
    let quiet = 0
    for (let turns = 0; quiet < 3; turns++) {
      if (turns === 100)
        throw new Error(
          'Secondary-mutation provider did not reach its settled comparison cut',
        )
      const beforeActivity = activity
      await turn()
      quiet = pending === 0 && beforeActivity === activity ? quiet + 1 : 0
    }
    sample('settled ordered window')
  }
  try {
    await resource.preload()
    const initial = sample('initial ordered window')
    unsubscribe = resource.subscribe(() => {
      activity++
      sample('public change')
    })
    await runMutation(initial, rows.replacement, [rows.changed], rows.current)
    if (h.followup === 'leading-group move') {
      stage = 'leading-group move'
      phase = 'initial'
      const before = sample('leading-group initial window')
      await runMutation(
        before,
        rows.leadingReplacement,
        rows.movedGroup,
        rows.leadingOrder,
      )
    }
    observe('exact provider answers', answers)
    observe(completed, true)
  } catch (error) {
    primary = { error }
  }
  release()
  const cleanupErrors: Array<unknown> = []
  for (const cleanup of [() => unsubscribe?.(), ...resource.cleanups])
    try {
      await cleanup()
    } catch (error) {
      cleanupErrors.push(error)
    }
  if (primary) {
    if (cleanupErrors.length)
      throw new AggregateError(
        [primary.error, ...cleanupErrors],
        'Secondary mutation primary and cleanup failures',
        { cause: primary.error },
      )
    throw primary.error
  }
  if (cleanupErrors.length)
    throw new AggregateError(cleanupErrors, 'Secondary mutation cleanup failed')
}

// Every held-phase observation is checked, including a callback that vanishes
// before the later snapshot. The settled cut also checks the current source
// prefix, so an accidental correct visible row cannot hide a latent gap.
export function check(
  h: History,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof model>,
): Verdict {
  for (const item of trace) {
    if (item.checkpoint === 'provider request started') {
      const started = item.value as { phase: string; request: RequestData }
      if (
        started.phase !== 'initial' &&
        !isBoundedRepairRequest(started.request, h)
      )
        return {
          kind: 'violation',
          law: 'bounded secondary-order repair',
          checkpoint: item.checkpoint,
          difference: `A direct explicit-ID top-N window has a sufficient finite prefix; observed ${JSON.stringify(started.request)}.`,
        }
    }
    const value = item.value as Snapshot & {
      phase?: string
      stage?: 'secondary' | 'leading-group move'
    }
    const leading = value.stage === 'leading-group move'
    const premise = trace.find(
      (entry) =>
        entry.checkpoint === 'finite-prefix premise' &&
        (entry.value as { stage: string }).stage === value.stage,
    )?.value as { missingReplacement: boolean } | undefined
    const facts = trace.find(
      (entry) =>
        entry.checkpoint === 'held acquisition facts' &&
        (entry.value as { stage: string }).stage === value.stage,
    )?.value as
      | { heldStarted: number; heldDelivered: number; pending: number }
      | undefined
    const heldAcquisition =
      facts !== undefined &&
      facts.heldStarted > 0 &&
      facts.heldDelivered === 0 &&
      facts.pending > 0
    const initial =
      item.checkpoint === 'initial ordered window' ||
      item.checkpoint === 'leading-group initial window'
    const settled = item.checkpoint === 'settled ordered window'
    const held =
      [
        'public change',
        'immediate post mutation',
        'held public snapshot',
      ].includes(item.checkpoint) && value.phase === 'held'
    const releasing =
      item.checkpoint === 'public change' && value.phase === 'released'
    if (!initial && !settled && !held && !releasing) continue
    const before = leading ? expected.final : expected.initial
    const after = leading ? expected.leading : expected.final
    const wanted =
      initial || (held && premise?.missingReplacement) ? before : after
    // Owning the replacement removes the missing-fact requirement; it does
    // not let a required asynchronous repair publish a partial graph result.
    // A real held acquisition permits the coherent old or completed window.
    const correct =
      releasing || (held && !premise?.missingReplacement && heldAcquisition)
        ? isDeepStrictEqual(value.rows, before) ||
          isDeepStrictEqual(value.rows, after)
        : isDeepStrictEqual(value.rows, wanted)
    if (value.status !== 'ready' || !correct)
      return {
        kind: 'violation',
        law: held
          ? 'atomic secondary-order repair publication'
          : 'ordered window',
        checkpoint: item.checkpoint,
        difference: `Expected ${JSON.stringify(wanted)}, observed ${JSON.stringify(value)}.`,
      }
    if (
      settled &&
      (leading ? expected.leadingPrefix : expected.prefix).some(
        (row) => !value.source.some((stored) => isDeepStrictEqual(stored, row)),
      )
    )
      return {
        kind: 'violation',
        law: 'current ordered source prefix',
        checkpoint: item.checkpoint,
        difference: 'A required current source-prefix row is absent.',
      }
  }
  if (!trace.some((item) => item.checkpoint === completed))
    return { kind: 'pass' }
  const required = [
    'history inputs',
    'initial ordered window',
    'finite-prefix premise',
    'immediate post mutation',
    'held public snapshot',
    'held acquisition facts',
    'settled ordered window',
    'exact provider answers',
  ]
  const requiredStages =
    h.followup === 'leading-group move'
      ? ['secondary', 'leading-group move']
      : ['secondary']
  const missingCuts = requiredStages.flatMap((stage) =>
    required
      .filter(
        (cut) =>
          ![
            'history inputs',
            'initial ordered window',
            'exact provider answers',
          ].includes(cut),
      )
      .filter(
        (cut) =>
          !trace.some(
            (item) =>
              item.checkpoint === cut &&
              (item.value as { stage?: string }).stage === stage,
          ),
      ),
  )
  if (
    required.some((cut) => !trace.some((item) => item.checkpoint === cut)) ||
    (h.followup === 'leading-group move' &&
      !trace.some(
        (item) => item.checkpoint === 'leading-group initial window',
      )) ||
    missingCuts.length > 0
  )
    return {
      kind: 'violation',
      law: 'secondary mutation observation completeness',
      checkpoint: completed,
      difference: `Missing required cut from ${JSON.stringify(required)}.`,
    }
  const entered = new Set(
    trace
      .filter((item) => item.checkpoint === 'reach')
      .map((item) => item.value),
  )
  const missing = [
    mutationState(h.receiver),
    ...(h.followup === 'leading-group move'
      ? [leadingMoveState(h.receiver), heldState(h.receiver)]
      : []),
  ].filter((state) => !entered.has(state))
  return missing.length
    ? {
        kind: 'violation',
        law: 'secondary mutation measured reach',
        checkpoint: completed,
        difference: `Finite-prefix/held-acquisition witness not measured: ${missing.join(', ')}. This is a coverage-premise failure, not a requirement to acquire already held rows.`,
      }
    : { kind: 'pass' }
}

// Core's source receiver uses the same operations as real sync adapters. The
// native receiving factory lives in query-db tests, so core imports no Query
// package or second DB runtime. All expected results remain above.
export const createSecondaryMutationCoreSource: Factory = ({
  id,
  history: h,
  answer,
}) => {
  let sync!: Parameters<SyncConfig<Row, number>['sync']>[0]
  const installed = new Map<number, Row>()
  const source = createCollection<Row, number>({
    id,
    getKey: (row) => row.id,
    syncMode: 'on-demand',
    autoIndex: h.autoIndex,
    defaultIndexType: BasicIndex,
    defaultStringCollation: { stringSort: 'lexical' },
    sync: {
      sync(operations) {
        sync = operations
        sync.markReady()
        return {
          async loadSubset(request) {
            const rows = await answer(request)
            sync.begin()
            for (const row of rows) {
              const prior = installed.get(row.id)
              if (prior && isDeepStrictEqual(prior, row)) continue
              sync.write({
                type: prior ? 'update' : 'insert',
                value: { ...row },
              })
              installed.set(row.id, row)
            }
            const receipt = sync.commit()
            if (receipt !== true) await receipt
          },
          unloadSubset() {},
        }
      },
    },
  })
  const live = createLiveQueryCollection((q) =>
    q
      .from({ [h.alias]: source })
      .orderBy((values) => values[h.alias]!.rank, h.direction)
      .orderBy((values) => values[h.alias]!.tie, h.secondaryDirection)
      .orderBy((values) => values[h.alias]!.id, 'asc')
      .limit(h.width)
      .select((values) => ({
        id: values[h.alias]!.id,
        rank: values[h.alias]!.rank,
        tie: values[h.alias]!.tie,
      })),
  )
  const project = ({ id: rowId, rank, tie }: Row): Row => ({
    id: rowId,
    rank,
    tie,
  })
  return {
    receiver: 'source-core',
    functionKeyUsed: () => false,
    preload: () => live.preload(),
    async update(rows) {
      sync.begin()
      for (const row of rows) {
        sync.write({
          type: 'update',
          value: row,
        })
        installed.set(row.id, row)
      }
      const receipt = sync.commit()
      if (receipt !== true) await receipt
    },
    snapshot: () => ({
      rows: live.toArray.map(project),
      source: source.toArray.map(project),
      status: live.status,
    }),
    subscribe(callback) {
      const subscription = live.subscribeChanges(callback, {
        includeInitialState: false,
      })
      return () => subscription.unsubscribe()
    },
    cleanups: [() => live.cleanup(), () => source.cleanup()],
  }
}

function calibrationsFor(
  receiver: Receiver,
): Array<Calibration<History, History>> {
  const constructed = constructions.find((builder) =>
    builder.enters.includes(heldState(receiver)),
  )!.name
  return [
    {
      name: `${receiver}: rejects full-source substitution for an available bounded repair`,
      history: { constructed },
      law: 'bounded secondary-order repair',
      corrupt(trace) {
        const started = trace.find(
          (item) =>
            item.checkpoint === 'provider request started' &&
            (item.value as { phase: string }).phase !== 'initial',
        )!
        return trace.map((item) =>
          item !== started
            ? item
            : {
                ...item,
                value: {
                  ...(item.value as object),
                  request: {
                    where: null,
                    cursor: null,
                    orderBy: null,
                    limit: undefined,
                    offset: undefined,
                  },
                },
              },
        )
      },
    },
    {
      name: `${receiver}: rejects the locally plausible replacement during held delivery`,
      history: { constructed },
      law: 'atomic secondary-order repair publication',
      corrupt(trace) {
        const input = trace.find(
          (item) => item.checkpoint === 'history inputs',
        )!.value as History
        const rows = rowsFor(input)
        const locallyPlausible = [
          ...rows.leadingOrder.slice(1, input.width + 1),
        ]
        return trace.map((item) =>
          item.checkpoint === 'held public snapshot' &&
          (item.value as { stage: string }).stage === 'leading-group move'
            ? {
                ...item,
                value: { ...(item.value as object), rows: locallyPlausible },
              }
            : item,
        )
      },
    },
    {
      name: `${receiver}: rejects a transient callback before a restored held snapshot`,
      history: { constructed },
      law: 'atomic secondary-order repair publication',
      corrupt(trace) {
        const held = trace.find(
          (item) =>
            item.checkpoint === 'held public snapshot' &&
            (item.value as { stage: string }).stage === 'leading-group move',
        )!
        return [
          ...trace.slice(0, trace.indexOf(held)),
          {
            checkpoint: 'public change',
            value: { ...(held.value as object), rows: [] },
          },
          ...trace.slice(trace.indexOf(held)),
        ]
      },
    },
    {
      name: `${receiver}: rejects a fresh generated output without actual held-acquisition reach`,
      history: { constructed },
      law: 'secondary mutation measured reach',
      corrupt: (trace) => trace.filter((item) => item.checkpoint !== 'reach'),
    },
    {
      name: `${receiver}: rejects a missing settled comparison cut`,
      history: { constructed },
      law: 'secondary mutation observation completeness',
      corrupt: (trace) =>
        trace.filter((item) => item.checkpoint !== 'settled ordered window'),
    },
  ]
}

// The bug's fixed history replays exactly the shared model, production driver
// and comparison. Distinct secondary values and stable IDs reconstruct the
// secondary replacement without supplying its expected answer. The old mixed
// input and its original label remain in the contract-rescope source archive.
const regression: Omit<History, 'receiver'> = {
  direction: 'asc',
  secondaryDirection: 'asc',
  textFirst: false,
  autoIndex: 'eager',
  width: 1,
  digit: 2,
  tieBase: 0,
  tieStep: 10,
  ids: [0, 1, 2, 3, 4, 5],
  alias: 'row',
  followup: 'none',
}

export function registerSecondaryMutationHistories(options: {
  id: string
  receivers: ReadonlyArray<Receiver>
  factory: Factory
  owns: ReadonlyArray<string>
}): void {
  const arbitrary = history.map(
    (input): History =>
      options.receivers.includes(input.receiver)
        ? input
        : { ...input, receiver: options.receivers[0]! },
    (input) => {
      if (
        !history.canShrinkWithoutContext(input) ||
        !options.receivers.includes(input.receiver)
      )
        throw new Error(
          'A secondary-mutation history belongs to another receiving path',
        )
      return input
    },
  )
  oracleProperty({
    id: options.id,
    law: {
      statement:
        'Authoritative source-sort changes preserve recomputed windows and bounded repair. Original secondary-only histories retain every value cut; a distinct leading-group move supplies the measured missing-fact asynchronous repair witness.',
      authority:
        'Primary pagination orderBy/limit law; ARCHITECTURE.md Atomic window publication; maintainer decision ordered-sort-invalidation-2026-11-25 allowing bounded repair for any sort-column change when the correct window needs it; ordered-pagination-contract-2026-11-30 homogeneous sort columns.',
      limits:
        'Direct unfiltered windows; homogeneous numeric or lexical string leading values, a separate numeric secondary field, explicit unique numeric IDs, widths1–3, both primary/secondary directions, eager/off indexing and exact cursor-aware controlled providers. Every receiver has minimum32 secondary-update constructions and minimum16 group-move/held-delivery constructions. A coherent old or recomputed window is allowed during actual held repair when its replacement is already owned; missing replacement retains the old window. Bounded request forms are checked, without a transfer-volume or latency claim. No optimistic, arbitrary-domain, framework-host, provider-conformance or implicit remote key-order claim.',
    },
    owns: options.owns,
    histories: {
      arbitrary,
      runs: 16,
      fixedSeeds: [20261125],
      fixed: options.receivers.flatMap((receiver) =>
        (['none', 'leading-group move'] as const).map((followup) => ({
          name: `${receiver}: secondary-only move reorders a complete homogeneous tie${followup === 'none' ? '' : ', then a leading-group move reveals the tail'}`,
          history: {
            ...regression,
            receiver,
            followup,
            ids: [...regression.ids],
          },
        })),
      ),
      states: options.receivers.flatMap((receiver) => [
        mutationState(receiver),
        leadingMoveState(receiver),
        heldState(receiver),
      ]),
      constructed: constructions.filter((builder) =>
        options.receivers.some((receiver) =>
          builder.enters.includes(mutationState(receiver)),
        ),
      ),
    },
    model,
    driver: (input, observe) => drive(input, observe, options.factory),
    check,
    calibrations: options.receivers.flatMap(calibrationsFor),
    timeout: 180_000,
  })
}
