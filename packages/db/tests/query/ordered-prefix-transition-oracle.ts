/**
 * This oracle owns the public window of an ordered live query while source
 * sort values and the requested window change, checked on its rows after each
 * write and window move settles. In ordered-work-oracle.property.test.ts it
 * owns `src/query/live/ordered-source-loader.ts` and the ordered source-row
 * counts and prefix reads it uses.
 *
 * ```ts
 * write({ type: 'update', value: { id, rank } })      // → live rows equal the source filtered, sorted and sliced to the window
 * live.utils.setWindow({ offset: 1, limit: 2 })        // → that window of the filtered, sorted source, after immediate or held provider answers
 * write({ type: 'update', value: { id, rank: null } }) // → the same recomputed window, when the row was the boundary of a completed answer, and again after its rank is restored
 * ```
 *
 * A source prefix proves rows in its declared order, independently of rows
 * installed by other acquisitions. Changing a source sort value or a requested
 * window must preserve the independently filtered and sorted public window.
 * A held provider answer is not an applied receipt: these histories hold only
 * the former, and the shared driver retains its applied-settlement judgments.
 *
 * Authority: ARCHITECTURE.md Ordered requests, continuation, and recovery and
 * normative publication law. The existing eager-window array model recomputes
 * every row judgment. The native count facts below establish receiving premises
 * only; internal counts, ranges and generations are never model answers.
 *
 * Limits: one finite numeric source domain with null/undefined companions,
 * joined eligibility, native indexed on-demand provider, direct setWindow and
 * immediate/held honest answers. Actual nullish extractor returns are retained
 * as tagged diagnostics but are not claimed as reached until native evidence
 * confirms them. No Date, external provider, exact-range, reader quota or new
 * availability/work law is added.
 */
import fc from 'fast-check'
import { oracleProperty } from '../oracle-config.js'
import {
  observeComparison,
  recordedComparison,
} from './ordered-comparison-oracle.js'
import { heldEagerWindowVerdict } from './ordered-work-model-oracle.js'
import type {
  EagerCase,
  EagerCommand,
  HeldEagerWindowObservation,
} from './ordered-work-model-oracle.js'
import type {
  PrimitivePrefixCountEntry,
  PrimitivePrefixCountPhase,
  PrimitivePrefixValue,
  PrimitivePrefixWrite,
  PrimitivePrefixWriteStart,
} from './ordered-primitive-prefix-observation.js'
import type { Observation, Verdict } from '../oracle-property.js'

export type PrefixAdapterAttempt = {
  attemptId: number
  step: number
  target: boolean
  ordered: boolean
  cursor: boolean
  limit: number | undefined
  held: boolean
  cancelled: boolean
}
export type PrefixAdapterAnswer = {
  attemptId: number | undefined
  answerId: number
  step: number
  target: boolean
  ordered: boolean
  cursor: boolean
  limit: number | undefined
  keys: Array<number>
  boundaryKey: number | undefined
  boundaryRank: number | null | undefined
  applied: boolean
  rejected: boolean
}
export type PrefixBoundarySelection = {
  step: number
  phase: `selected` | `write-nullish` | `restore-finite`
  answerId: number
  key: number
  originalRank: number
  leadingRank: number
  before: PrimitivePrefixValue
}
export type PrefixTransitionEvent =
  | { kind: `held-window`; fact: HeldEagerWindowObservation }
  | {
      kind: `count`
      phase: PrimitivePrefixCountPhase
      entry: PrimitivePrefixCountEntry
    }
  | { kind: `write`; write: PrimitivePrefixWrite }
  | {
      kind: `adapter-attempt`
      phase: `issued` | `held` | `cancelled`
      attempt: PrefixAdapterAttempt
    }
  | {
      kind: `adapter-answer`
      phase: `answered` | `applied` | `rejected`
      answer: PrefixAdapterAnswer
    }
  | { kind: `write-start`; start: PrimitivePrefixWriteStart }
  | {
      kind: `window-request`
      step: number
      offset: number
      limit: number
      heldAttemptIds: Array<number>
    }
  | { kind: `boundary-selection`; selection: PrefixBoundarySelection }
export type PrefixTransitionObservation = {
  attempts?: Array<PrefixAdapterAttempt>
  answers?: Array<PrefixAdapterAnswer>
  selections?: Array<PrefixBoundarySelection>
  entries: Array<PrimitivePrefixCountEntry>
  writes: Array<PrimitivePrefixWrite>
  heldRequests: number
  heldChanges: number
  settled: { offset: number; limit: number } | undefined
  requests: Array<{
    target: boolean
    ordered: boolean
    cursor: boolean
    offset: number | undefined
    limit: number | undefined
    keys: Array<number>
  }>
}
const transitions = [
  `none`,
  `head-to-number`,
  `number-to-head`,
  `delete-head`,
] as const
const fields = {
  direction: fc.constantFrom(`asc` as const, `desc` as const),
  head: fc.constantFrom(`null` as const, `undefined` as const),
  transition: fc.constantFrom(...transitions),
  latency: fc.constantFrom(`immediate` as const, `held` as const),
  transport: fc.constantFrom(`offset` as const, `cursor` as const),
  firstId: fc.integer({ min: 1, max: 30 }),
  firstRank: fc.integer({ min: -5, max: 5 }),
  spacing: fc.integer({ min: 1, max: 3 }),
  tieExtra: fc.integer({ min: 2, max: 6 }),
  width: fc.integer({ min: 1, max: 3 }),
  offset: fc.integer({ min: 0, max: 1 }),
}
const historyInput = fc.record(fields)
// Contextless construction checks reconstruct the original field grammar and
// reject a derived live-write flag that disagrees with the authored latency.
const arbitrary = historyInput.map(
  (history) => ({
    ...history,
    liveDuringHeldMove: history.latency === `held`,
  }),
  (value) => {
    if (typeof value !== `object` || value === null)
      throw new Error(`Expected a source-prefix transition history`)
    const { liveDuringHeldMove, ...history } = value as Record<string, unknown>
    if (
      !historyInput.canShrinkWithoutContext(history) ||
      liveDuringHeldMove !== (history.latency === `held`)
    )
      throw new Error(`Expected a source-prefix transition history`)
    return history
  },
)
type History = typeof arbitrary extends fc.Arbitrary<infer H> ? H : never
const routeState = (
  h: Pick<History, `direction` | `head` | `transition` | `latency`> & {
    liveDuringHeldMove?: boolean
  },
) =>
  `${h.direction} ${h.head} ${h.transition} ${h.latency}${h.latency === `held` && h.liveDuringHeldMove ? ` with live write` : ``} source-prefix/window transition`
const afterState = (
  h: Pick<History, `direction` | `head` | `transition` | `latency`> & {
    liveDuringHeldMove?: boolean
  },
) => `${routeState(h)}: native numeric count after source/window transition`
const fenceState = (
  h: Parameters<typeof routeState>[0],
  fence: `loadMore` | `loadPage`,
) => `${routeState(h)}: native numeric ${fence} count entry`
const routes = ([`asc`, `desc`] as const).flatMap((direction) =>
  ([`null`, `undefined`] as const).flatMap((head) =>
    transitions.flatMap((transition) =>
      ([`immediate`, `held`] as const).map((latency) => ({
        direction,
        head,
        transition,
        latency,
        liveDuringHeldMove: latency === `held`,
      })),
    ),
  ),
)
const constructions = routes.map((route) => ({
  name: routeState(route),
  enters: [
    routeState(route),
    afterState(route),
    ...([`loadMore`, `loadPage`] as const).map((fence) =>
      fenceState(route, fence),
    ),
  ],
  build: (drawn: History): History => ({ ...drawn, ...route }),
}))

// The authored head is followed by one large source tie with only one joined
// member eligible. The first settled window ends within that tie. Its explicit
// enlargement needs a strict successor, which receives both native count
// fences without deciding their answer from those fences. Later updates move
// a rank into/out of the nullish group; offset/window changes follow them.
function plan(h: History): EagerCase {
  const sign = h.direction === `asc` ? 1 : -1
  const rank = (position: number) =>
    sign * (h.firstRank + h.spacing * position) + 0
  const head = (h.head === `null` ? null : undefined) as unknown as number
  const tieCount = h.tieExtra + 5
  const initial = [
    { id: h.firstId, rank: head, eligible: true },
    ...Array.from({ length: tieCount + 12 }, (_, i) => ({
      id: h.firstId + i + 1,
      rank: rank(i < tieCount ? 0 : i - tieCount + 1),
      eligible: i === 0 || i >= tieCount,
    })),
  ]
  const transition: Array<EagerCommand> =
    h.transition === `head-to-number`
      ? [{ type: `upsert`, id: h.firstId, rank: rank(0), eligible: true }]
      : h.transition === `number-to-head`
        ? [{ type: `upsert`, id: h.firstId + 1, rank: head, eligible: true }]
        : h.transition === `delete-head`
          ? [{ type: `delete`, id: h.firstId }]
          : [{ type: `touch`, id: h.firstId }]
  return {
    path: `on-demand`,
    provider: `forward`,
    filter: `joined`,
    indexed: true,
    direction: h.direction,
    nulls: `first`,
    terms: 1,
    offset: 0,
    limit: 2,
    fillers: 0,
    latency: h.latency,
    cancellation: `cooperative`,
    ...(h.transport === `offset`
      ? { continuationTransport: `offset` as const }
      : {}),
    initial,
    history: [
      { type: `move`, offset: 0, limit: 3 },
      { type: `drain` },
      ...transition,
      { type: `move`, offset: h.offset, limit: 3 + h.width },
      ...(h.latency === `held` && h.liveDuringHeldMove
        ? [
            {
              type: `upsert` as const,
              id: h.firstId + tieCount + 1,
              rank: rank(2),
              eligible: true,
            },
          ]
        : []),
      { type: `answer` },
      { type: `drain` },
      { type: `move`, offset: h.offset, limit: 2 + h.width },
      { type: `drain` },
    ],
  }
}
const checkpoint = `source-prefix transition receiving facts`
function received(trace: ReadonlyArray<Observation>) {
  return trace.find((entry) => entry.checkpoint === checkpoint)?.value as
    PrefixTransitionObservation | undefined
}
const fail = (difference: string): Verdict => ({
  kind: `violation`,
  law: `source-prefix transition receiving premise`,
  checkpoint,
  difference,
})
function hasFence(
  actual: PrefixTransitionObservation,
  fence: `loadMore` | `loadPage`,
) {
  return actual.entries.some(
    (entry) =>
      entry.target &&
      entry.step < 2 &&
      entry.fence === fence &&
      entry.requesting === (fence === `loadPage`) &&
      entry.boundaryPresent &&
      entry.extracted.some((value) => value.kind === `number`),
  )
}
function hasLaterCount(actual: PrefixTransitionObservation) {
  return actual.entries.some(
    (entry) =>
      entry.target &&
      entry.step >= 3 &&
      (entry.fence === `loadMore` || entry.fence === `loadPage`) &&
      entry.extracted.some((value) => value.kind === `number`),
  )
}
function receivingPremise(
  h: History,
  trace: ReadonlyArray<Observation>,
): Verdict {
  const actual = received(trace)
  if (
    !actual ||
    !actual.settled ||
    actual.settled.offset !== h.offset ||
    actual.settled.limit !== 2 + h.width
  )
    return fail(`Missing final native settled window`)
  for (const fence of [`loadMore`, `loadPage`] as const)
    if (!hasFence(actual, fence))
      return fail(
        `Missing native numeric ${fence} count entry before the source transition`,
      )
  if (!hasLaterCount(actual))
    return fail(
      `Missing native numeric count after the source/window transition`,
    )
  if (h.latency === `held` && actual.heldRequests < 1)
    return fail(`The held schedule did not hold a provider request`)
  if (h.latency === `held` && h.liveDuringHeldMove && actual.heldChanges < 1)
    return fail(`The live write did not reach an in-flight provider request`)
  const expectedKey = h.firstId + (h.transition === `number-to-head` ? 1 : 0)
  const expectedType = h.transition === `delete-head` ? `delete` : `update`
  const expectedKind = h.transition === `head-to-number` ? `number` : h.head
  if (
    !actual.writes.some(
      (write) =>
        write.step === 2 &&
        write.key === expectedKey &&
        write.type === expectedType &&
        write.rank.kind === expectedKind,
    )
  )
    return fail(
      `Missing native source transition write ${expectedType}/${expectedKey}/${expectedKind}`,
    )
  if (
    !actual.requests.some(
      (request) => request.target && request.ordered && request.cursor,
    )
  )
    return fail(`No native target continuation was received`)
  return { kind: `pass` }
}
// The same independent held-snapshot judgment used by the common driver is
// also applied to raw observations. Bound calibrations can therefore challenge
// a coherent wrong read/publication bundle without rewriting the recorded row
// verdict, native answer facts, or model's previously accepted closed snapshot.
function heldPublicationCheck(trace: ReadonlyArray<Observation>): Verdict {
  for (const observation of trace) {
    if (observation.checkpoint !== `source-prefix passive fact`) continue
    const event = observation.value as PrefixTransitionEvent
    if (event.kind !== `held-window`) continue
    const verdict = heldEagerWindowVerdict(event.fact)
    if (verdict.kind === `violation`) return verdict
  }
  return { kind: `pass` }
}
function check(h: History, trace: ReadonlyArray<Observation>): Verdict {
  const rowJudgment = recordedComparison(h, trace)
  if (rowJudgment.kind === `violation`) return rowJudgment
  const held = heldPublicationCheck(trace)
  if (held.kind === `violation`) return held
  const premise = receivingPremise(h, trace)
  if (premise.kind === `violation`) return premise
  for (const required of [
    routeState(h),
    afterState(h),
    ...([`loadMore`, `loadPage`] as const).map((fence) => fenceState(h, fence)),
  ])
    if (
      !trace.some(
        (entry) => entry.checkpoint === `reach` && entry.value === required,
      )
    )
      return fail(`Missing ${required}`)
  return { kind: `pass` }
}
export function registerPrefixTransitionHistories(options: {
  owns: ReadonlyArray<string>
  run: (
    input: EagerCase,
    observe: (fact: PrefixTransitionObservation) => void,
    observeEvent?: (event: PrefixTransitionEvent) => void,
  ) => Promise<unknown>
}): void {
  oracleProperty({
    id: `ordered-work.source-prefix-transitions`,
    law: {
      statement: `Changes to source sort values and requested offsets/windows retain the independently recomputed ordered public window across honest immediate or held provider answers.`,
      authority: `ARCHITECTURE.md Ordered requests, continuation, and recovery; normative atomic publication law; existing eager-window row model.`,
      limits: `Native indexed on-demand numeric source with nullish head and complete leading tie, joined eligibility, one source transition and three window changes. Holds provider answers only. Native nullish helper argument entry, external providers and Date accessors are unconfirmed. Refusal, conservative ranges and existing work bounds remain unchanged.`,
    },
    owns: options.owns,
    histories: {
      arbitrary,
      runs: 24,
      fixedSeeds: [20261212],
      states: constructions.flatMap(({ enters }) => enters),
      constructed: constructions,
    },
    label: routeState,
    model: (h, trace) => recordedComparison(h, trace),
    driver: async (h, observe) => {
      await observeComparison(h, observe, async () => {
        await options.run(
          plan(h),
          (actual) => {
            observe(checkpoint, actual)
            for (const fence of [`loadMore`, `loadPage`] as const)
              if (hasFence(actual, fence))
                observe(`reach`, fenceState(h, fence))
            if (hasLaterCount(actual)) observe(`reach`, afterState(h))
            if (
              receivingPremise(h, [{ checkpoint, value: actual }]).kind ===
              `pass`
            )
              observe(`reach`, routeState(h))
          },
          (event) => observe(`source-prefix passive fact`, event),
        )
      })
    },
    check,
    calibrations: constructions.flatMap(({ name, enters }) => [
      ...enters.map((required) => ({
        name: `${name} rejects missing ${required}`,
        history: { constructed: name },
        law: `source-prefix transition receiving premise`,
        difference: `Missing ${required}`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter(
            (entry) => entry.checkpoint !== `reach` || entry.value !== required,
          ),
      })),
      {
        name: `${name} rejects missing receiving facts`,
        history: { constructed: name },
        law: `source-prefix transition receiving premise`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter((entry) => entry.checkpoint !== checkpoint),
      },
      ...([`loadMore`, `loadPage`] as const).map((fence) => ({
        name: `${name} rejects missing ${fence} count`,
        history: { constructed: name },
        law: `source-prefix transition receiving premise`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) =>
            entry.checkpoint !== checkpoint
              ? entry
              : {
                  ...entry,
                  value: {
                    ...(entry.value as PrefixTransitionObservation),
                    entries: (
                      entry.value as PrefixTransitionObservation
                    ).entries.filter((count) => count.fence !== fence),
                  },
                },
          ),
      })),
      {
        name: `${name} rejects missing count after the source/window transition`,
        history: { constructed: name },
        law: `source-prefix transition receiving premise`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) =>
            entry.checkpoint !== checkpoint
              ? entry
              : {
                  ...entry,
                  value: {
                    ...(entry.value as PrefixTransitionObservation),
                    entries: (
                      entry.value as PrefixTransitionObservation
                    ).entries.filter((count) => count.step < 3),
                  },
                },
          ),
      },
      {
        name: `${name} rejects absent source write`,
        history: { constructed: name },
        law: `source-prefix transition receiving premise`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) =>
            entry.checkpoint !== checkpoint
              ? entry
              : {
                  ...entry,
                  value: {
                    ...(entry.value as PrefixTransitionObservation),
                    writes: [],
                  },
                },
          ),
      },
    ]),
  })
  registerEstablishedBoundaryHistories(options)
}

/**
 * The earlier source-transition grammar does not move the established strict
 * successor: it changes the head or a tie member. This companion first selects
 * the last row of a completed honest target adapter continuation, using only
 * adapter-answer keys and model ranks. A wider move then supplies passive
 * native evidence that this independently selected row is the established
 * boundary. Only after that move starts does the history change the selected
 * row to null/undefined and restore its original finite rank.
 *
 * Selection is a model-only fixture action. It changes neither source rows nor
 * demand. The writes are ordinary existing upserts. Counts/private generations
 * never select the row or predict public results. A private boundary's later
 * invalidation may lawfully prevent nullish helper entry; that entry remains
 * unclaimed unless a native extractor actually returns the nullish value.
 * Held schedule admission additionally correlates actual attempt, answer and
 * applied-receipt callbacks with native write/window entry. Authored drain
 * order alone does not establish those states; cancellation stays legal.
 */
const boundarySchedules = [
  `immediate`,
  `held restore before answer`,
  `held restore after answer`,
  `held superseding window before answer`,
] as const
const boundaryInput = fc.record({
  ...fields,
  latency: fc.constant(`immediate` as const),
  transition: fc.constant(`none` as const),
  schedule: fc.constantFrom(...boundarySchedules),
})
// The schedule determines the exposed latency. Its inverse restores the inner
// constant while checking both derived fields against the same input grammar.
const boundaryArbitrary = boundaryInput.map(
  (history) => ({
    ...history,
    latency:
      history.schedule === `immediate`
        ? (`immediate` as const)
        : (`held` as const),
    liveDuringHeldMove: false,
  }),
  (value) => {
    if (typeof value !== `object` || value === null)
      throw new Error(`Expected an established-boundary transition history`)
    const { liveDuringHeldMove, latency, ...input } = value as Record<
      string,
      unknown
    >
    const history = { ...input, latency: `immediate` as const }
    if (
      !boundaryInput.canShrinkWithoutContext(history) ||
      latency !== (history.schedule === `immediate` ? `immediate` : `held`) ||
      liveDuringHeldMove !== false
    )
      throw new Error(`Expected an established-boundary transition history`)
    return history
  },
)
type BoundaryHistory =
  typeof boundaryArbitrary extends fc.Arbitrary<infer H> ? H : never
const boundaryState = (
  h: Pick<BoundaryHistory, `direction` | `head` | `schedule`>,
  part: string,
) => `${h.direction} ${h.head} ${h.schedule}: ${part}`
const boundaryParts = [
  `completed adapter answer selects a strict successor`,
  `selected successor is the native established boundary`,
  `selected boundary row moves finite to nullish and back`,
  `settled window after selected-boundary transitions`,
] as const
const heldPublicationPart = `actual move-associated held public snapshot observed`
const requiredBoundaryParts = (h: Pick<BoundaryHistory, `schedule`>) =>
  h.schedule === `immediate`
    ? boundaryParts
    : [...boundaryParts, heldPublicationPart]
// A small fixed reconstruction uses the same grammar, model, driver and check.
// The original diagnostic's fixed-seed constructed unit remains unchanged;
// these concrete parameters are not claimed to be its five recorded bases.
const heldPublicationRegression: BoundaryHistory = {
  direction: `asc`,
  head: `null`,
  transition: `none`,
  latency: `held`,
  transport: `cursor`,
  firstId: 1,
  firstRank: 0,
  spacing: 1,
  tieExtra: 2,
  width: 1,
  offset: 0,
  schedule: `held restore before answer`,
  liveDuringHeldMove: false,
}
function boundaryPlan(h: BoundaryHistory): EagerCase {
  const base = plan(h)
  const leadingRank = (h.direction === `asc` ? 1 : -1) * h.firstRank + 0
  const restore: EagerCommand = {
    type: `write-answer-boundary`,
    destination: `original`,
  }
  return {
    ...base,
    history: [
      { type: `move`, offset: 0, limit: 3 },
      { type: `drain` },
      { type: `select-answer-boundary`, leadingRank },
      { type: `move`, offset: 0, limit: 3 + h.width },
      { type: `write-answer-boundary`, destination: h.head },
      ...(h.schedule === `held restore after answer`
        ? [{ type: `drain` as const }, restore]
        : h.schedule === `held superseding window before answer`
          ? [
              { type: `move` as const, offset: h.offset, limit: 4 + h.width },
              restore,
            ]
          : [restore]),
      { type: `drain` },
      { type: `move`, offset: h.offset, limit: 4 + h.width },
      { type: `drain` },
    ],
  }
}
const boundaryCheckpoint = `established source-boundary receiving facts`
const boundaryFail = (difference: string): Verdict => ({
  kind: `violation`,
  law: `established source-boundary receiving premise`,
  checkpoint: boundaryCheckpoint,
  difference,
})
function boundaryFacts(trace: ReadonlyArray<Observation>) {
  return trace.find((entry) => entry.checkpoint === boundaryCheckpoint)
    ?.value as PrefixTransitionObservation | undefined
}
// Trace position is this recorder's local observation clock. It relates actual
// adapter callbacks, source write entry/application and public window calls;
// it is not a product timestamp, a requested scheduling order or a quota.
function boundarySchedulePremise(
  h: BoundaryHistory,
  trace: ReadonlyArray<Observation>,
  selected: PrefixBoundarySelection,
  toNullish: PrefixBoundarySelection,
  restored: PrefixBoundarySelection,
): Verdict {
  if (h.latency !== `held`) return { kind: `pass` }
  const facts = trace.flatMap((observation, at) =>
    observation.checkpoint === `source-prefix passive fact`
      ? [{ at, event: observation.value as PrefixTransitionEvent }]
      : [],
  )
  const starts = facts.flatMap(({ at, event }) =>
    event.kind === `write-start` ? [{ at, start: event.start }] : [],
  )
  const writes = facts.flatMap(({ at, event }) =>
    event.kind === `write` ? [{ at, write: event.write }] : [],
  )
  const attempts = facts.flatMap(({ at, event }) =>
    event.kind === `adapter-attempt`
      ? [{ at, phase: event.phase, attempt: event.attempt }]
      : [],
  )
  const answers = facts.flatMap(({ at, event }) =>
    event.kind === `adapter-answer`
      ? [{ at, phase: event.phase, answer: event.answer }]
      : [],
  )
  const windows = facts.flatMap(({ at, event }) =>
    event.kind === `window-request` ? [{ at, window: event }] : [],
  )
  const originalRank = (rank: PrimitivePrefixValue) =>
    rank.kind === `number` && rank.value === selected.originalRank
  const nullStart = starts.find(
    ({ start }) =>
      start.step === toNullish.step &&
      start.key === selected.key &&
      start.rank.kind === h.head,
  )
  const restoreStart = starts.find(
    ({ start }) =>
      start.step === restored.step &&
      start.key === selected.key &&
      originalRank(start.rank),
  )
  const nullApplied = writes.find(
    ({ write }) =>
      write.step === toNullish.step &&
      write.key === selected.key &&
      write.rank.kind === h.head &&
      write.applied &&
      !write.rejected,
  )
  const restoreApplied = writes.find(
    ({ write }) =>
      write.step === restored.step &&
      write.key === selected.key &&
      originalRank(write.rank) &&
      write.applied &&
      !write.rejected,
  )
  if (
    !nullStart ||
    !restoreStart ||
    !nullApplied ||
    !restoreApplied ||
    nullStart.at >= nullApplied.at ||
    restoreStart.at >= restoreApplied.at ||
    nullStart.at >= restoreStart.at
  )
    return boundaryFail(
      `Missing ordered native write-entry/applied facts for the selected boundary`,
    )
  const activeHeld = (ids: ReadonlyArray<number>, at: number) =>
    ids.some((id) => {
      const issued = attempts.find(
        (fact) =>
          fact.phase === `issued` &&
          fact.attempt.attemptId === id &&
          fact.attempt.target &&
          fact.at < at,
      )
      const held = attempts.find(
        (fact) =>
          fact.phase === `held` &&
          fact.attempt.attemptId === id &&
          fact.attempt.target &&
          fact.attempt.held &&
          !fact.attempt.cancelled &&
          fact.at < at,
      )
      return (
        issued !== undefined &&
        held !== undefined &&
        issued.at < held.at &&
        !attempts.some(
          (fact) =>
            fact.phase === `cancelled` &&
            fact.attempt.attemptId === id &&
            fact.at < at,
        ) &&
        !answers.some(
          (fact) =>
            fact.phase === `answered` &&
            fact.answer.attemptId === id &&
            fact.at < at,
        )
      )
    })
  if (!activeHeld(nullStart.start.heldAttemptIds, nullStart.at))
    return boundaryFail(
      `No correlated live held target attempt at the selected nullish write`,
    )
  // An old attempt may cancel. A later repair attempt may supply the answer;
  // no particular attempt must survive invalidation or be answered after abort.
  const completed = answers.flatMap((answered) => {
    const { answer } = answered
    if (
      answered.phase !== `answered` ||
      !answer.target ||
      answer.rejected ||
      answer.answerId === selected.answerId ||
      answer.attemptId === undefined
    )
      return []
    const issued = attempts.find(
      (fact) =>
        fact.phase === `issued` &&
        fact.attempt.attemptId === answer.attemptId &&
        fact.attempt.target &&
        fact.at < answered.at,
    )
    const held = attempts.find(
      (fact) =>
        fact.phase === `held` &&
        fact.attempt.attemptId === answer.attemptId &&
        fact.attempt.target &&
        fact.attempt.held &&
        !fact.attempt.cancelled &&
        fact.at < answered.at,
    )
    if (
      !issued ||
      !held ||
      issued.at >= held.at ||
      issued.attempt.ordered !== answer.ordered ||
      issued.attempt.cursor !== answer.cursor ||
      issued.attempt.limit !== answer.limit ||
      attempts.some(
        (fact) =>
          fact.phase === `cancelled` &&
          fact.attempt.attemptId === answer.attemptId &&
          fact.at < answered.at,
      )
    )
      return []
    const applied = answers.find(
      (fact) =>
        fact.answer.answerId === answer.answerId &&
        fact.answer.attemptId === answer.attemptId &&
        fact.answer.target &&
        fact.answer.applied &&
        !fact.answer.rejected &&
        fact.at >= answered.at &&
        (fact.phase === `applied` || fact.phase === `answered`),
    )
    return applied ? [{ answered: answered.at, applied: applied.at }] : []
  })
  if (h.schedule === `held restore after answer`) {
    if (
      !completed.some(
        (answer) =>
          answer.answered > nullApplied.at && answer.applied < restoreStart.at,
      )
    )
      return boundaryFail(
        `No correlated held answer and applied receipt between the nullish write and restoration`,
      )
  } else {
    if (!completed.some((answer) => answer.answered > restoreApplied.at))
      return boundaryFail(`No correlated held answer applied after restoration`)
    if (
      h.schedule === `held restore before answer` &&
      answers.some(
        (answer) =>
          answer.phase === `answered` &&
          answer.answer.target &&
          answer.at > nullStart.at &&
          answer.at < restoreApplied.at,
      )
    )
      return boundaryFail(
        `A target answer preceded the claimed restoration-before-answer cut`,
      )
    if (h.schedule === `held superseding window before answer`) {
      const windowRequest = windows.find(
        ({ at, window }) =>
          at > nullStart.at &&
          at < restoreStart.at &&
          window.offset === h.offset &&
          window.limit === 4 + h.width &&
          activeHeld(window.heldAttemptIds, at),
      )
      if (
        !windowRequest ||
        !completed.some(
          (answer) =>
            answer.answered > restoreApplied.at &&
            answer.answered > windowRequest.at,
        )
      )
        return boundaryFail(
          `No public superseding window during held target work followed by an applied held answer after restoration`,
        )
    }
  }
  return { kind: `pass` }
}

function boundaryPremise(
  h: BoundaryHistory,
  trace: ReadonlyArray<Observation>,
): Verdict {
  const actual = boundaryFacts(trace)
  const selected = actual?.selections?.find(
    (selection) => selection.phase === `selected`,
  )
  const answer = actual?.answers?.find(
    (candidate) => candidate.answerId === selected?.answerId,
  )
  if (
    !actual ||
    !selected ||
    !answer ||
    !answer.target ||
    !answer.applied ||
    answer.rejected ||
    !answer.ordered ||
    !answer.cursor ||
    answer.limit === undefined ||
    answer.boundaryKey !== selected.key ||
    answer.boundaryRank !== selected.originalRank ||
    !Number.isFinite(selected.originalRank) ||
    !(h.direction === `asc`
      ? selected.originalRank > selected.leadingRank
      : selected.originalRank < selected.leadingRank)
  )
    return boundaryFail(
      `Missing completed strict-successor adapter answer independent of loader state`,
    )
  const toNullish = actual.selections?.find(
    (selection) => selection.phase === `write-nullish`,
  )
  const restored = actual.selections?.find(
    (selection) => selection.phase === `restore-finite`,
  )
  const native = actual.entries.find(
    (entry) =>
      entry.target &&
      entry.boundaryKey === selected.key &&
      entry.step > selected.step &&
      entry.step < (toNullish?.step ?? -1) &&
      entry.boundaryPresent &&
      entry.boundaryRank.kind === `number` &&
      entry.boundaryRank.value === selected.originalRank &&
      (entry.fence === `loadMore` || entry.fence === `loadPage`) &&
      entry.extracted.some(
        (value) =>
          value.kind === `number` && value.value === selected.originalRank,
      ),
  )
  if (!native)
    return boundaryFail(
      `The independently selected row was not observed as the established native count boundary before its write`,
    )
  const incremental = trace.some((observation) => {
    if (observation.checkpoint !== `source-prefix passive fact`) return false
    const event = observation.value as PrefixTransitionEvent
    return (
      event.kind === `count` &&
      event.phase === `argument` &&
      event.entry.countId === native.countId &&
      event.entry.boundaryKey === selected.key &&
      event.entry.extracted.some(
        (value) =>
          value.kind === `number` && value.value === selected.originalRank,
      )
    )
  })
  if (!incremental)
    return boundaryFail(
      `Missing incremental native argument fact before later row judgments`,
    )
  if (
    !toNullish ||
    !restored ||
    toNullish.key !== selected.key ||
    restored.key !== selected.key ||
    toNullish.answerId !== selected.answerId ||
    restored.answerId !== selected.answerId ||
    toNullish.before.kind !== `number` ||
    toNullish.before.value !== selected.originalRank ||
    restored.before.kind !== h.head ||
    restored.step <= toNullish.step
  )
    return boundaryFail(
      `Missing same selected-boundary row transition finite to ${h.head} and back`,
    )
  if (
    !actual.writes.some(
      (write) =>
        write.step === toNullish.step &&
        write.key === selected.key &&
        write.rank.kind === h.head &&
        write.applied &&
        !write.rejected,
    ) ||
    !actual.writes.some(
      (write) =>
        write.step === restored.step &&
        write.key === selected.key &&
        write.rank.kind === `number` &&
        write.rank.value === selected.originalRank &&
        write.applied &&
        !write.rejected,
    )
  )
    return boundaryFail(
      `Selected-boundary writes did not both reach applied settlement`,
    )
  const schedule = boundarySchedulePremise(
    h,
    trace,
    selected,
    toNullish,
    restored,
  )
  if (schedule.kind === `violation`) return schedule
  if (
    h.schedule !== `immediate` &&
    !trace.some((observation) => {
      if (observation.checkpoint !== `source-prefix passive fact`) return false
      const event = observation.value as PrefixTransitionEvent
      return (
        event.kind === `held-window` &&
        event.fact.step === toNullish.step &&
        event.fact.moves.length > 0 &&
        event.fact.targetHeldRequests > 0 &&
        event.fact.targetHeldAttemptIds.length > 0 &&
        event.fact.closed.ids.length > 0
      )
    })
  )
    return boundaryFail(
      `Missing actual move-associated held public snapshot observation`,
    )
  if (
    h.latency === `held` &&
    (actual.heldRequests < 1 || actual.heldChanges < 1)
  )
    return boundaryFail(
      `The held schedule did not change the selected boundary while provider work was in flight`,
    )
  if (
    !actual.settled ||
    actual.settled.offset !== h.offset ||
    actual.settled.limit !== 4 + h.width
  )
    return boundaryFail(
      `Missing final settled window after both selected-boundary writes`,
    )
  return { kind: `pass` }
}
function boundaryCheck(
  h: BoundaryHistory,
  trace: ReadonlyArray<Observation>,
): Verdict {
  // An earlier original row/publication/Work mismatch keeps its exact law and
  // checkpoint. Already emitted primitive facts remain in the trace, but do
  // not turn that result into a targeted helper-entry or mutant-kill claim.
  const original = recordedComparison(h, trace)
  if (original.kind === `violation`) return original
  const held = heldPublicationCheck(trace)
  if (held.kind === `violation`) return held
  const premise = boundaryPremise(h, trace)
  if (premise.kind === `violation`) return premise
  for (const part of requiredBoundaryParts(h))
    if (
      !trace.some(
        (entry) =>
          entry.checkpoint === `reach` &&
          entry.value === boundaryState(h, part),
      )
    )
      return boundaryFail(`Missing ${boundaryState(h, part)}`)
  return { kind: `pass` }
}
// Only this existing selected nullish-write cut is corrupted. All source,
// provider, selection, timing and final-window facts remain unchanged. The
// matching empty publication is observation corruption, not an adapter event.
function corruptHeldPublication(
  trace: ReadonlyArray<Observation>,
  mode: `read` | `publication` | `both` | `settlement`,
): Array<Observation> {
  let corruptedCount = 0
  const corrupted = trace.map((observation) => {
    if (observation.checkpoint !== `source-prefix passive fact`)
      return observation
    const event = observation.value as PrefixTransitionEvent
    if (
      corruptedCount > 0 ||
      event.kind !== `held-window` ||
      event.fact.step !== 4 ||
      event.fact.moves.length === 0 ||
      event.fact.closed.ids.length === 0
    )
      return observation
    corruptedCount++
    const fact = event.fact
    return {
      ...observation,
      value: {
        ...event,
        fact: {
          ...fact,
          ...(mode === `read` || mode === `both` ? { ids: [] } : {}),
          ...(mode === `publication` || mode === `both`
            ? {
                publications:
                  fact.publications.length > 0
                    ? fact.publications.map(() => [])
                    : [[]],
              }
            : {}),
          ...(mode === `settlement`
            ? {
                moves: fact.moves.map((move) => ({
                  ...move,
                  outcome: `fulfilled` as const,
                })),
              }
            : {}),
        },
      },
    }
  })
  if (corruptedCount !== 1)
    throw new Error(`Bound calibration missed its actual held public cut`)
  return corrupted
}

function omitLaterAnswers(
  trace: ReadonlyArray<Observation>,
): Array<Observation> {
  const selectedId = boundaryFacts(trace)?.selections?.find(
    (selection) => selection.phase === `selected`,
  )?.answerId
  return trace.flatMap((observation) => {
    if (observation.checkpoint === `source-prefix passive fact`) {
      const event = observation.value as PrefixTransitionEvent
      if (
        event.kind === `adapter-answer` &&
        event.answer.answerId !== selectedId
      )
        return []
    }
    return [
      observation.checkpoint !== boundaryCheckpoint
        ? observation
        : {
            ...observation,
            value: {
              ...(observation.value as PrefixTransitionObservation),
              answers: (
                observation.value as PrefixTransitionObservation
              ).answers?.filter((answer) => answer.answerId === selectedId),
            },
          },
    ]
  })
}
function omitLaterAppliedReceipts(
  trace: ReadonlyArray<Observation>,
): Array<Observation> {
  const selectedId = boundaryFacts(trace)?.selections?.find(
    (selection) => selection.phase === `selected`,
  )?.answerId
  return trace.flatMap((observation) => {
    if (observation.checkpoint !== `source-prefix passive fact`)
      return [observation]
    const event = observation.value as PrefixTransitionEvent
    if (event.kind !== `adapter-answer` || event.answer.answerId === selectedId)
      return [observation]
    if (event.phase === `applied`) return []
    return [
      {
        ...observation,
        value: { ...event, answer: { ...event.answer, applied: false } },
      },
    ]
  })
}
function moveLaterAnswersAfterRestoration(
  trace: ReadonlyArray<Observation>,
): Array<Observation> {
  const selectedId = boundaryFacts(trace)?.selections?.find(
    (selection) => selection.phase === `selected`,
  )?.answerId
  const moved: Array<Observation> = []
  const kept = trace.filter((observation) => {
    if (observation.checkpoint !== `source-prefix passive fact`) return true
    const event = observation.value as PrefixTransitionEvent
    if (event.kind !== `adapter-answer` || event.answer.answerId === selectedId)
      return true
    moved.push(observation)
    return false
  })
  return [...kept, ...moved]
}

function registerEstablishedBoundaryHistories(
  options: Parameters<typeof registerPrefixTransitionHistories>[0],
): void {
  const boundaryConstructions = ([`asc`, `desc`] as const).flatMap(
    (direction) =>
      ([`null`, `undefined`] as const).flatMap((head) =>
        boundarySchedules.map((schedule) => {
          const route = { direction, head, schedule }
          return {
            name: boundaryState(route, `established-boundary transitions`),
            schedule,
            enters: requiredBoundaryParts(route).map((part) =>
              boundaryState(route, part),
            ),
            build: (drawn: BoundaryHistory): BoundaryHistory => ({
              ...drawn,
              ...route,
              latency: schedule === `immediate` ? `immediate` : `held`,
            }),
          }
        }),
      ),
  )
  oracleProperty({
    id: `ordered-work.established-boundary-transitions`,
    law: {
      statement: `Changing the row established by a completed ordered adapter answer from a finite sort value into the nullish group and back preserves the independently recomputed public window through legal window and provider-answer schedules.`,
      authority: `Existing ARCHITECTURE.md Ordered requests, continuation, and recovery; applied settlement; atomic window publication; shared eager-window independent array model.`,
      limits: `Native indexed on-demand numeric/nullish joined source, an independently selected completed strict-successor adapter answer, immediate or held provider answers, original-rank restoration and optional superseding window. A passive native key/value agreement admits the established-boundary premise. Held timing additionally requires correlated actual attempt/answer/applied events at the named write/window cuts; an unmet construction remains an instrument reach gap. Actual helper arguments becoming nullish, artificially held applied receipts, private reset commands, Date accessors and external providers remain unclaimed. No new availability, tightness, chosen-reader or Work quota.`,
    },
    owns: options.owns,
    histories: {
      arbitrary: boundaryArbitrary,
      runs: 24,
      fixedSeeds: [20261214],
      fixed: [
        {
          name: `held selected boundary restoration keeps the completed public window`,
          history: heldPublicationRegression,
        },
      ],
      states: boundaryConstructions.flatMap(({ enters }) => enters),
      constructed: boundaryConstructions.map(({ name, enters, build }) => ({
        name,
        enters,
        build,
      })),
    },
    label: (h) => boundaryState(h, `established-boundary transitions`),
    model: (h, trace) => recordedComparison(h, trace),
    driver: async (h, observe) => {
      await observeComparison(h, observe, async () => {
        const prefix: Array<Observation> = []
        await options.run(
          boundaryPlan(h),
          (actual) => {
            const observation = {
              checkpoint: boundaryCheckpoint,
              value: actual,
            }
            prefix.push(observation)
            observe(observation.checkpoint, observation.value)
            if (boundaryPremise(h, prefix).kind === `pass`)
              for (const part of requiredBoundaryParts(h))
                observe(`reach`, boundaryState(h, part))
          },
          (event) => {
            const observation = {
              checkpoint: `source-prefix passive fact`,
              value: event,
            }
            prefix.push(observation)
            observe(observation.checkpoint, observation.value)
          },
        )
      })
    },
    check: boundaryCheck,
    calibrations: boundaryConstructions.flatMap(
      ({ name, enters, schedule }) => [
        ...(schedule === `immediate`
          ? []
          : [
              ...([`read`, `publication`, `both`, `settlement`] as const).map(
                (mode) => ({
                  name: `${name} rejects wrong held ${mode}`,
                  history: { constructed: name },
                  law: `atomic imperative window publication`,
                  corrupt: (trace: ReadonlyArray<Observation>) =>
                    corruptHeldPublication(trace, mode),
                }),
              ),
              {
                name: `${name} rejects a missing actual held public observation`,
                history: { constructed: name },
                law: `established source-boundary receiving premise`,
                corrupt: (trace: ReadonlyArray<Observation>) =>
                  trace.filter(
                    (observation) =>
                      observation.checkpoint !== `source-prefix passive fact` ||
                      (observation.value as PrefixTransitionEvent).kind !==
                        `held-window`,
                  ),
              },
              {
                name: `${name} rejects missing later answers while preserving the selected answer`,
                history: { constructed: name },
                law: `established source-boundary receiving premise`,
                corrupt: omitLaterAnswers,
              },
              {
                name: `${name} rejects provider return without the later applied receipt`,
                history: { constructed: name },
                law: `established source-boundary receiving premise`,
                corrupt: omitLaterAppliedReceipts,
              },
              {
                name: `${name} rejects missing later held-attempt identities`,
                history: { constructed: name },
                law: `established source-boundary receiving premise`,
                corrupt: (trace: ReadonlyArray<Observation>) => {
                  const actual = boundaryFacts(trace)
                  const selectedId = actual?.selections?.find(
                    (selection) => selection.phase === `selected`,
                  )?.answerId
                  const selectedAttempt = actual?.answers?.find(
                    (answer) => answer.answerId === selectedId,
                  )?.attemptId
                  return trace.filter((observation) => {
                    if (observation.checkpoint !== `source-prefix passive fact`)
                      return true
                    const event = observation.value as PrefixTransitionEvent
                    return (
                      event.kind !== `adapter-attempt` ||
                      event.phase !== `held` ||
                      event.attempt.attemptId === selectedAttempt
                    )
                  })
                },
              },
            ]),
        ...(schedule === `held restore after answer`
          ? [
              {
                name: `${name} rejects later answers moved after restoration`,
                history: { constructed: name },
                law: `established source-boundary receiving premise`,
                corrupt: moveLaterAnswersAfterRestoration,
              },
            ]
          : []),
        ...(schedule === `held superseding window before answer`
          ? [
              {
                name: `${name} rejects a missing intervening public window call`,
                history: { constructed: name },
                law: `established source-boundary receiving premise`,
                corrupt: (trace: ReadonlyArray<Observation>) => {
                  const actual = boundaryFacts(trace)
                  const first =
                    actual?.selections?.find(
                      (selection) => selection.phase === `write-nullish`,
                    )?.step ?? -1
                  const last =
                    actual?.selections?.find(
                      (selection) => selection.phase === `restore-finite`,
                    )?.step ?? -1
                  return trace.filter((observation) => {
                    if (observation.checkpoint !== `source-prefix passive fact`)
                      return true
                    const event = observation.value as PrefixTransitionEvent
                    return (
                      event.kind !== `window-request` ||
                      event.step <= first ||
                      event.step >= last
                    )
                  })
                },
              },
            ]
          : []),
        ...enters.map((required) => ({
          name: `${name} rejects missing ${required}`,
          history: { constructed: name },
          law: `established source-boundary receiving premise`,
          difference: `Missing ${required}`,
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.filter(
              (entry) =>
                entry.checkpoint !== `reach` || entry.value !== required,
            ),
        })),
        {
          name: `${name} rejects missing completed adapter answer`,
          history: { constructed: name },
          law: `established source-boundary receiving premise`,
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.map((entry) =>
              entry.checkpoint !== boundaryCheckpoint
                ? entry
                : {
                    ...entry,
                    value: {
                      ...(entry.value as PrefixTransitionObservation),
                      answers: [],
                    },
                  },
            ),
        },
        {
          name: `${name} rejects a source transition without native boundary agreement`,
          history: { constructed: name },
          law: `established source-boundary receiving premise`,
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.map((entry) =>
              entry.checkpoint !== boundaryCheckpoint
                ? entry
                : {
                    ...entry,
                    value: {
                      ...(entry.value as PrefixTransitionObservation),
                      entries: (
                        entry.value as PrefixTransitionObservation
                      ).entries.map((count) => ({
                        ...count,
                        boundaryKey: undefined,
                      })),
                    },
                  },
            ),
        },
        {
          name: `${name} rejects final-only count recording`,
          history: { constructed: name },
          law: `established source-boundary receiving premise`,
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.filter(
              (entry) =>
                entry.checkpoint !== `source-prefix passive fact` ||
                (entry.value as PrefixTransitionEvent).kind !== `count`,
            ),
        },
        {
          name: `${name} preserves an original row failure with earlier passive facts`,
          history: { constructed: name },
          law: `controlled original row comparison`,
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace
              .filter((entry) => entry.checkpoint !== boundaryCheckpoint)
              .map((entry) =>
                entry.checkpoint !== `existing comparison`
                  ? entry
                  : {
                      checkpoint: `controlled original row cut`,
                      value: {
                        type: `ordered comparison`,
                        verdict: {
                          kind: `violation`,
                          law: `controlled original row comparison`,
                          checkpoint: `controlled original row cut`,
                          difference: `Wrong public row at the original comparison`,
                        },
                      },
                    },
              ),
        },
        {
          name: `${name} rejects missing applied selected-boundary writes`,
          history: { constructed: name },
          law: `established source-boundary receiving premise`,
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.map((entry) =>
              entry.checkpoint !== boundaryCheckpoint
                ? entry
                : {
                    ...entry,
                    value: {
                      ...(entry.value as PrefixTransitionObservation),
                      writes: [],
                    },
                  },
            ),
        },
      ],
    ),
  })
}
