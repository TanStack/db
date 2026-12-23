/**
 * This oracle owns the promise that a successful Electric response recovers
 * only failures that preceded its receipt, checked on Collection health and
 * errors after each response applies. Each host that registers it names the
 * production code it owns in its own `owns` list.
 *
 * ```ts
 * response U1 received during outage A, applied after later failures open outage B // → B stays
 * a response U2 received after B and applied                                       // → clears B
 * ```
 *
 * A successful response can recover only failures that preceded its receipt.
 *
 * The December 1 "Retain the newer outage" decision separates provider response
 * receipt from local source application. U1 is received while outage A is open,
 * then its real acceptance or application waits while later requests fail. U1
 * must leave a later outage B intact; an applied later response U2 can clear B.
 * Authority: docs/contributing/oracle-reviews/2026-12-01-electric-outage-response-order.md,
 * the Electric five-failure/count-reset contract and glossary failure frames.
 *
 * This is an additive node of the guarded-admission owner. Its event fold below
 * knows response order and opaque error identities, not production queues or
 * latches. It preserves the original guarded scenarios and replay coordinates.
 * Utility settlement is not evidence of application (#2265). Controlled HTTP
 * framing does not prescribe the installed SDK's subscriber or request counts.
 *
 * The receiver answers to the comparison too. A failed durable read keeps the
 * public facts and announcements it followed, and the missing durable cut then
 * blocks a pass. A failed health unsubscribe is a `causal outage receiving
 * cleanup` violation that names every receiving failure; it ranks after any
 * semantic violation in the observed prefix. A duplicate receipt for U1's held
 * batch never stands in for the original receipt that the hold names.
 */
import { fc } from '@fast-check/vitest'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import { withReceivingDiagnostics } from '../../db/tests/receiving-diagnostics'
import { withRealHost } from '../../db/tests/real-host-budget'
import { projectCausalOutageTimestamps } from './electric-causal-outage-timestamps'
import type { Observation } from '../../db/tests/oracle-property'
import type { RealHostBudget } from '../../db/tests/real-host-budget'

export type CausalOutageHistory = {
  hold: `acceptance` | `application`
  laterFailures: 4 | 5
  errorValues: `distinct` | `reused`
  paged: boolean
  key: number
  label: string
}
// Mutant receiving drivers use real source controls and the real durable read.
// These faults are calibration inputs, never generated legal histories. The
// last four fault the receiver itself: its durable read at outage A, its health
// unsubscribe, or its receipt bookkeeping, which sees one extra applied receipt
// for U1's held batch beside the original.
export type CausalOutageFault =
  | `transient health`
  | `later observation failure`
  | `transient health then later observation failure`
  | `durable read failure at outage A`
  | `unsubscribe failure`
  | `durable read failure at outage A then unsubscribe failure`
  | `duplicate held receipt`
export type CausalOutageValue = `A` | `B` | `shared` | `unknown`
export type CausalOutagePhase =
  `outage A` | `U1 held` | `later failures` | `U1 applied` | `U2 applied`
export type CausalOutageRow = { id: number; label: string }
export type CausalOutageReceipt = {
  id: number
  // Positive row writes supply response attribution; a deletion cannot do so.
  writes: number
  completedResponseReceived: boolean
  accepted: `pending` | `fulfilled` | `rejected`
  applied: `pending` | `fulfilled` | `rejected`
}
export type CausalOutageCut = {
  phase: CausalOutagePhase
  rows: Array<CausalOutageRow>
  // A later receiving read may fail after these public/source facts existed.
  // Absence blocks a pass, but cannot erase their earlier finite violation.
  durableRows?: Array<CausalOutageRow>
  status: string
  terminalError: boolean
  frame: {
    present: boolean
    value?: CausalOutageValue
    at?: number
    entries: Array<{ value: CausalOutageValue; at: number }>
  }
  // Actual source report arguments are identified inside the receiving host.
  reports: Array<CausalOutageValue>
  failuresRejected: { A: number; B: number }
  healthEvents: Array<CausalOutageHealthEvent>
  laterFailuresProcessed: number
  holdEntered: boolean
  optimisticPersisting: boolean
  u1Received: boolean
  u1Framing: Array<`partial` | `complete`>
  fetchValuesSame?: boolean
  u2Received: boolean
  u1?: CausalOutageReceipt
  u2?: CausalOutageReceipt
  // Raw source commit observations are diagnostic, without a callback-count law.
  receipts?: Array<
    CausalOutageReceipt & { response?: `baseline` | `U1` | `U2` }
  >
}
export type CausalOutageHealthEvent = Pick<
  CausalOutageCut,
  | `rows`
  | `status`
  | `terminalError`
  | `frame`
  | `reports`
  | `failuresRejected`
  | `u1Received`
  | `u2Received`
>
export type CausalOutageRecording = {
  trace: Array<CausalOutageCut>
  cleanupErrors: ReadonlyArray<string>
  tail?: {
    phase: CausalOutagePhase
    healthEvents: Array<CausalOutageHealthEvent>
    afterCut?: boolean
  }
  bodyFailure?: string
}

export function causalOutageRows(history: CausalOutageHistory) {
  return {
    initial: { id: history.key, label: `initial:${history.label}` },
    older: { id: history.key, label: `older:${history.label}` },
    recovery: { id: history.key, label: `recovery:${history.label}` },
  }
}

const profile = (history: CausalOutageHistory) =>
  `${history.hold}; ${history.laterFailures} later failures; ${history.errorValues}; ${history.paged ? `paged completion` : `one response`}`
const profiles = ([`acceptance`, `application`] as const).flatMap((hold) =>
  ([4, 5] as const).flatMap((laterFailures) =>
    ([`distinct`, `reused`] as const).flatMap((errorValues) =>
      [false, true].map((paged) => ({
        hold,
        laterFailures,
        errorValues,
        paged,
      })),
    ),
  ),
)

function corruptCausalRecording(
  observations: ReadonlyArray<Observation>,
  corrupt: (recording: CausalOutageRecording) => CausalOutageRecording,
) {
  return observations.map((entry) =>
    entry.checkpoint === `causal outage trace`
      ? { ...entry, value: corrupt(entry.value as CausalOutageRecording) }
      : entry,
  )
}

function corruptCausalTrace(
  observations: ReadonlyArray<Observation>,
  corrupt: (
    cut: CausalOutageCut,
    recording: CausalOutageRecording,
  ) => CausalOutageCut,
) {
  return corruptCausalRecording(observations, (recording) => ({
    ...recording,
    trace: recording.trace.map((cut) => corrupt(cut, recording)),
  }))
}

// A public announcement carrying a cut's own facts with another frame.
const announcement = (
  cut: CausalOutageCut,
  frame: CausalOutageCut[`frame`],
): CausalOutageHealthEvent => ({
  rows: cut.rows,
  status: cut.status,
  terminalError: cut.terminalError,
  frame,
  reports: cut.reports,
  failuresRejected: cut.failuresRejected,
  u1Received: cut.u1Received,
  u2Received: cut.u2Received,
})

// A wrong U1-applied failure frame in the host's own clock, before the
// projection renames it. These calibrate the projection and the comparison
// together: one injective renaming must keep each fault visible.
type RawFrameFault = `retained timestamp` | `problem timestamp` | `nonfinite`
const corruptRawFrame =
  (fault: RawFrameFault) =>
  (recording: CausalOutageRecording): CausalOutageRecording => ({
    ...recording,
    trace: recording.trace.map((cut) => {
      if (cut.phase !== `U1 applied`) return cut
      const shift = (at: number) =>
        fault === `nonfinite` ? Number.NaN : at + 1
      const newest = cut.frame.entries.at(-1)?.at ?? 0
      return {
        ...cut,
        frame: {
          ...cut.frame,
          at:
            fault === `problem timestamp`
              ? newest + 1
              : shift(cut.frame.at ?? 0),
          entries:
            fault === `problem timestamp`
              ? cut.frame.entries
              : cut.frame.entries.map((entry) => ({
                  ...entry,
                  at: shift(entry.at),
                })),
        },
      }
    }),
  })

const establishing = (
  receipt: CausalOutageReceipt | undefined,
): receipt is CausalOutageReceipt =>
  receipt !== undefined &&
  Number.isSafeInteger(receipt.id) &&
  receipt.id > 0 &&
  receipt.writes > 0 &&
  receipt.completedResponseReceived

/**
 * Reach measures the supplied overlap premise, independently of health output.
 * It must not require a correct failure frame or let a generated history's
 * framing/identity labels stand in for received packets and rejection values.
 * Later U2 completion is a required pass condition, not a prerequisite for
 * preserving an already observed U1 retention violation.
 */
export function causalOutageReached(
  history: CausalOutageHistory,
  recording: CausalOutageRecording,
): Array<string> {
  const held = recording.trace.find(({ phase }) => phase === `U1 held`)
  const later = recording.trace.find(({ phase }) => phase === `later failures`)
  const framing = JSON.stringify(
    history.paged ? [`partial`, `complete`] : [`complete`],
  )
  if (
    !held?.holdEntered ||
    !later?.holdEntered ||
    !held.u1Received ||
    !later.u1Received ||
    !establishing(held.u1) ||
    !establishing(later.u1) ||
    held.u1.id !== later.u1.id ||
    held.u1.writes !== later.u1.writes ||
    held.u2Received ||
    later.u2Received ||
    held.u2 !== undefined ||
    later.u2 !== undefined ||
    held.laterFailuresProcessed !== 0 ||
    later.laterFailuresProcessed !== history.laterFailures ||
    JSON.stringify(held.u1Framing) !== framing ||
    JSON.stringify(later.u1Framing) !== framing ||
    held.fetchValuesSame !== undefined ||
    later.fetchValuesSame !== (history.errorValues === `reused`) ||
    held.failuresRejected.A !== 5 ||
    later.failuresRejected.A !== 5 ||
    held.failuresRejected.B !== 0 ||
    later.failuresRejected.B !== history.laterFailures ||
    held.u1.applied !== `pending` ||
    later.u1.applied !== `pending` ||
    held.u1.accepted !==
      (history.hold === `acceptance` ? `pending` : `fulfilled`) ||
    later.u1.accepted !==
      (history.hold === `acceptance` ? `pending` : `fulfilled`) ||
    (history.hold === `application` &&
      (!held.optimisticPersisting || !later.optimisticPersisting))
  )
    return []
  return [profile(history)]
}

/**
 * A model report occurrence is a fifth failed request after a successful
 * response, not a required reportError call. Frame entries are error values.
 * A response records the
 * report frontier that existed when it arrived. Application retires only those
 * occurrences. Filtering the existing frame keeps a reused value's original
 * place and timestamp while any newer occurrence still keeps that value open.
 * Logical report ordinals express order only; host clocks are never predicted.
 */
export function causalOutageModel(history: CausalOutageHistory) {
  type Value = Exclude<CausalOutageValue, `unknown`>
  const first: Value = history.errorValues === `reused` ? `shared` : `A`
  const second: Value = history.errorValues === `reused` ? `shared` : `B`
  let failures = 0
  let reportOrdinal = 0
  let open: Array<{ ordinal: number; value: Value }> = []
  let frame: Array<Value> = []
  const reports: Array<Value> = []
  const frontiers = new Map<`U1` | `U2`, number>()
  const expected: Array<{
    phase: CausalOutagePhase
    frame: Array<Value>
    reports: Array<Value>
  }> = []
  const fail = (value: Value) => {
    if (++failures !== 5) return
    open.push({ ordinal: ++reportOrdinal, value })
    reports.push(value)
    if (!frame.includes(value)) frame.push(value)
  }
  const receive = (response: `U1` | `U2`) => {
    failures = 0
    frontiers.set(response, reportOrdinal)
  }
  const apply = (response: `U1` | `U2`) => {
    open = open.filter(({ ordinal }) => ordinal > frontiers.get(response)!)
    frame = frame.filter((value) =>
      open.some((report) => report.value === value),
    )
  }
  const observe = (phase: CausalOutagePhase) =>
    expected.push({ phase, frame: [...frame], reports: [...reports] })
  for (let attempt = 0; attempt < 5; attempt++) fail(first)
  observe(`outage A`)
  receive(`U1`)
  observe(`U1 held`)
  for (let attempt = 0; attempt < history.laterFailures; attempt++) fail(second)
  observe(`later failures`)
  apply(`U1`)
  observe(`U1 applied`)
  receive(`U2`)
  apply(`U2`)
  observe(`U2 applied`)
  return expected
}

export function checkCausalOutage(
  history: CausalOutageHistory,
  recording: CausalOutageRecording,
) {
  const expected = causalOutageModel(history)
  const authored = causalOutageRows(history)
  const diagnostics = [
    ...recording.cleanupErrors,
    ...(recording.bodyFailure ? [recording.bodyFailure] : []),
  ]
  const fail = (phase: string, difference: string, law: string) =>
    withReceivingDiagnostics(violation(phase, difference, law), diagnostics)
  const framing = history.paged ? [`partial`, `complete`] : [`complete`]
  let heldReceipt: CausalOutageReceipt | undefined
  let missingDurableObservation: string | undefined
  const firstTimes = new Map<CausalOutageValue, number>()
  const same = (left: unknown, right: unknown) =>
    JSON.stringify(left) === JSON.stringify(right)
  const checkFrame = (
    frame: CausalOutageCut[`frame`],
    values: ReadonlyArray<CausalOutageValue>,
    checkpoint: string,
  ) => {
    if (
      frame.present !== Boolean(values.length) ||
      !same(
        frame.entries.map(({ value }) => value),
        values,
      ) ||
      frame.value !== values.at(-1)
    )
      return fail(
        checkpoint,
        `the public failure frame lost a causally newer report or kept an already recovered report`,
        `causal outage retention`,
      )
    for (const entry of frame.entries) {
      if (!Number.isFinite(entry.at))
        return fail(
          checkpoint,
          `a failure frame lost its first-report timestamp`,
          `causal outage frame fidelity`,
        )
      if (!firstTimes.has(entry.value)) firstTimes.set(entry.value, entry.at)
      if (entry.at !== firstTimes.get(entry.value))
        return fail(
          checkpoint,
          `a retained error value changed its original frame timestamp`,
          `causal outage frame fidelity`,
        )
    }
    if (frame.at !== frame.entries.at(-1)?.at)
      return fail(
        checkpoint,
        `the problem timestamp differs from its newest retained failure`,
        `causal outage frame fidelity`,
      )
    return undefined
  }
  /**
   * Between established cuts, announcements can stutter or skip an unobserved
   * state. They must follow one permitted frame sequence. In particular B can
   * never disappear and return while U1 applies before U2 is received. Public
   * base rows witness a legitimate clear at the callback; receipt.then flags
   * can update afterward and are deliberately not used here.
   */
  const checkHealthEvents = (
    index: number,
    events: ReadonlyArray<CausalOutageHealthEvent>,
    afterCut = false,
  ) => {
    const prediction = expected[index]!
    const phase = prediction.phase
    const checkpoint = `${phase} health:change`
    const before = afterCut
      ? prediction.frame
      : (expected[index - 1]?.frame ?? [])
    const allowed = same(before, prediction.frame)
      ? [before]
      : [before, prediction.frame]
    const a = history.errorValues === `reused` ? `shared` : `A`
    const b = history.errorValues === `reused` ? `shared` : `B`
    let rank = 0
    for (const event of events) {
      if (
        (phase !== `U2 applied` && event.u2Received) ||
        (index >= 2 && !event.u1Received) ||
        event.failuresRejected.A > 5 ||
        event.failuresRejected.B > history.laterFailures
      )
        return fail(
          `receiving premise`,
          `${checkpoint}: a later response or unconstructed failure sequence arrived early`,
          `causal outage receiving reach`,
        )
      if (event.status !== `ready` || event.terminalError)
        return fail(
          checkpoint,
          `a public announcement changed the ready source's gate or terminal error`,
          `causal outage health`,
        )
      const values = event.frame.entries.map(({ value }) => value)
      const next = allowed.findIndex(
        (candidate, candidateRank) =>
          candidateRank >= rank && same(candidate, values),
      )
      if (next < 0)
        return fail(
          checkpoint,
          `a public announcement cleared, restored or replaced a failure outside the permitted response/application order`,
          `causal outage retention`,
        )
      if (
        (values.includes(a) && event.failuresRejected.A < 5) ||
        (a !== b && values.includes(b) && event.failuresRejected.B < 5)
      )
        return fail(
          checkpoint,
          `the public outage appeared before its fifth actual failed fetch`,
          `causal outage deciding cause`,
        )
      const frameFailure = checkFrame(event.frame, allowed[next]!, checkpoint)
      if (frameFailure) return frameFailure
      const possibleRows =
        index < 3
          ? [[authored.initial]]
          : index === 3
            ? [[authored.initial], [authored.older]]
            : [[authored.older], [authored.recovery]]
      if (!possibleRows.some((rows) => same(rows, event.rows)))
        return fail(
          checkpoint,
          `the public base is outside the authored source publication order`,
          `causal outage source application`,
        )
      if (
        allowed.length > 1 &&
        next === 1 &&
        index === 3 &&
        !same(event.rows, [authored.older])
      )
        return fail(
          checkpoint,
          `the older response cleared a prior report before its rows published`,
          `causal outage source application`,
        )
      if (
        allowed.length > 1 &&
        next === 1 &&
        index === 4 &&
        (!event.u2Received || !same(event.rows, [authored.recovery]))
      )
        return fail(
          checkpoint,
          `the later response cleared the outage before its received rows published`,
          `causal outage source application`,
        )
      rank = next
    }
    return undefined
  }
  // Judge the observed prefix in order. Missing later completion can never
  // replace a semantic violation already observed at an established cut.
  for (const [index, cut] of recording.trace.entries()) {
    const prediction = expected[index]
    if (!prediction || cut.phase !== prediction.phase)
      return fail(
        `receiving premise`,
        `the authored observation cuts are missing or out of order`,
        `causal outage receiving reach`,
      )
    if (cut.phase !== `U2 applied` && (cut.u2Received || cut.u2 !== undefined))
      return fail(
        `receiving premise`,
        `${cut.phase}: U2 arrived before its authored later response`,
        `causal outage receiving reach`,
      )
    if (
      cut.laterFailuresProcessed !== (index >= 2 ? history.laterFailures : 0) ||
      cut.failuresRejected.A !== 5 ||
      cut.failuresRejected.B !== (index >= 2 ? history.laterFailures : 0) ||
      JSON.stringify(cut.u1Framing) !==
        JSON.stringify(index === 0 ? [] : framing) ||
      cut.fetchValuesSame !==
        (index >= 2 ? history.errorValues === `reused` : undefined)
    )
      return fail(
        `receiving premise`,
        `${cut.phase}: actual failure processing or provider response framing was not reached`,
        `causal outage receiving reach`,
      )
    if (cut.phase === `outage A`) {
      if (cut.u1Received || cut.u1 !== undefined || cut.holdEntered)
        return fail(
          `receiving premise`,
          `U1 was already received before its authored response`,
          `causal outage receiving reach`,
        )
    } else {
      if (
        ((cut.phase === `U1 held` || cut.phase === `later failures`) &&
          !cut.holdEntered) ||
        !cut.u1Received ||
        !establishing(cut.u1)
      )
        return fail(
          `receiving premise`,
          `${cut.phase}: the completed U1 response's positive-write original receipt is missing`,
          `causal outage receiving reach`,
        )
      if (cut.phase === `U1 held`) heldReceipt = cut.u1
      else if (
        !heldReceipt ||
        cut.u1.id !== heldReceipt.id ||
        cut.u1.writes !== heldReceipt.writes
      )
        return fail(
          `receiving premise`,
          `${cut.phase}: the establishing U1 receipt changed after the hold`,
          `causal outage receiving reach`,
        )
      if (
        (cut.phase === `U1 applied` || cut.phase === `U2 applied`) &&
        (cut.u1.applied !== `fulfilled` || cut.u1.accepted !== `fulfilled`)
      )
        return fail(
          `receiving premise`,
          `${cut.phase}: U1's original receipt did not apply`,
          `causal outage receiving reach`,
        )
    }
    if (
      cut.phase === `U2 applied` &&
      (!cut.u2Received ||
        !establishing(cut.u2) ||
        cut.u2.id === cut.u1?.id ||
        cut.u2.accepted !== `fulfilled` ||
        cut.u2.applied !== `fulfilled`)
    )
      return fail(
        `receiving premise`,
        `the later completed U2 response's original receipt did not apply`,
        `causal outage receiving reach`,
      )
    if (!Array.isArray(cut.healthEvents))
      return fail(
        `receiving premise`,
        `${cut.phase}: the public health announcements were not recorded`,
        `causal outage receiving reach`,
      )
    const eventFailure = checkHealthEvents(index, cut.healthEvents)
    if (eventFailure) return eventFailure
    if (cut.status !== `ready` || cut.terminalError)
      return fail(
        cut.phase,
        `retrying a ready source changed its initial gate or terminal error`,
        `causal outage health`,
      )
    // Re-reporting an existing value, or eliding that redundant call, is free.
    // Preserve raw calls in the recording; compare their first-value order.
    if (
      JSON.stringify([...new Set(cut.reports)]) !==
      JSON.stringify([...new Set(prediction.reports)])
    )
      return fail(
        cut.phase,
        `the report arguments differ from the deciding failures after response count reset`,
        `causal outage deciding cause`,
      )
    const frameFailure = checkFrame(cut.frame, prediction.frame, cut.phase)
    if (frameFailure) return frameFailure
    if (cut.phase === `U1 held` || cut.phase === `later failures`) {
      if (
        cut.u1?.applied !== `pending` ||
        (history.hold === `acceptance`
          ? cut.u1.accepted !== `pending`
          : cut.u1.accepted !== `fulfilled` || !cut.optimisticPersisting)
      )
        return fail(
          cut.phase,
          `the actual establishing receipt escaped the declared hold`,
          `causal outage hold fidelity`,
        )
    }
    const expectedRows =
      cut.phase === `U2 applied`
        ? [authored.recovery]
        : cut.phase === `U1 applied`
          ? [authored.older]
          : [authored.initial]
    const expectedDurable =
      history.hold === `application` &&
      (cut.phase === `U1 held` || cut.phase === `later failures`)
        ? [authored.older]
        : expectedRows
    if (
      JSON.stringify(cut.rows) !== JSON.stringify(expectedRows) ||
      (cut.durableRows !== undefined &&
        JSON.stringify(cut.durableRows) !== JSON.stringify(expectedDurable))
    )
      return fail(
        cut.phase,
        `the authoritative base or durable rows disagree with the actual source receipt boundary`,
        `causal outage source application`,
      )
    if (cut.durableRows === undefined) missingDurableObservation ??= cut.phase
    const beforeFrame = expected[index - 1]?.frame ?? []
    if (
      !same(beforeFrame, prediction.frame) &&
      !same(
        cut.healthEvents.at(-1)?.frame.entries.map(({ value }) => value),
        prediction.frame,
      )
    )
      return fail(
        cut.phase,
        `the changed public frame has no matching final health:change announcement`,
        `causal outage health announcements`,
      )
    for (const value of firstTimes.keys())
      if (!prediction.frame.some((retained) => retained === value))
        firstTimes.delete(value)
  }
  if (recording.tail) {
    const index = recording.tail.afterCut
      ? recording.trace.length - 1
      : recording.trace.length
    if (recording.tail.phase !== expected[index]?.phase || index < 0)
      return fail(
        `receiving premise`,
        `trailing public announcements do not follow the last established cut`,
        `causal outage receiving reach`,
      )
    const eventFailure = checkHealthEvents(
      index,
      recording.tail.healthEvents,
      recording.tail.afterCut,
    )
    if (eventFailure) return eventFailure
  }
  // The judged prefix holds no semantic violation, so a failed receiver
  // decides next. Its difference carries every receiving failure, body failure
  // included, so neither can hide the other.
  if (recording.cleanupErrors.length)
    return fail(
      `receiving cleanup`,
      `the receiver did not release its observation: ${diagnostics.join(`; `)}`,
      `causal outage receiving cleanup`,
    )
  if (missingDurableObservation)
    return fail(
      `receiving premise`,
      `${missingDurableObservation}: the later durable observation is missing`,
      `causal outage receiving reach`,
    )
  if (recording.trace.length !== expected.length)
    return fail(
      `receiving premise`,
      `the observed prefix has no semantic violation but later completion is missing`,
      `causal outage receiving reach`,
    )
  return withReceivingDiagnostics(pass, diagnostics)
}

// Receiver faults use the application hold with a single U1 response.
const receiverFaultHistory = profile({
  hold: `application`,
  laterFailures: 4,
  errorValues: `distinct`,
  paged: false,
  key: 1,
  label: ``,
})

export function registerElectricCausalOutage(
  receive: (
    history: CausalOutageHistory,
    fault?: CausalOutageFault,
  ) => Promise<CausalOutageRecording>,
  options: {
    id: string
    host: string
    owns: Array<string>
    realHost?: RealHostBudget
  },
) {
  const execute = async (
    history: CausalOutageHistory,
    observe: (checkpoint: string, value: unknown) => void,
    fault?: CausalOutageFault,
    rawFault?: (recording: CausalOutageRecording) => CausalOutageRecording,
  ) => {
    const received = await receive(history, fault)
    const recording = rawFault ? rawFault(received) : received
    // Retain the actual premises and earliest public facts for receiving/reach
    // accounting, including histories whose semantic comparison is already RED.
    console.info(
      `ELECTRIC_CAUSAL_OUTAGE_EVIDENCE ${JSON.stringify({ property: options.id, history, fault, recording })}`,
    )
    observe(`causal outage trace`, projectCausalOutageTimestamps(recording))
  }
  withRealHost(
    options.realHost,
    oracleProperty,
  )({
    id: options.id,
    law: {
      statement: `Applying an older received response cannot clear a newer Electric outage; an applied response received after that outage can recover it.`,
      authority: `The December 1 Retain the newer outage decision, Electric five-failure/count-reset health contract and glossary failure-frame identity.`,
      limits: `One ready eager HTTP sync run on ${options.host}; controlled response framing and legal request failures. No queue/request-count or utility-settlement guarantee.`,
    },
    owns: options.owns,
    histories: {
      arbitrary: fc.record({
        hold: fc.noShrink(
          fc.constantFrom(`acceptance` as const, `application` as const),
        ),
        laterFailures: fc.noShrink(fc.constantFrom(4 as const, 5 as const)),
        errorValues: fc.noShrink(
          fc.constantFrom(`distinct` as const, `reused` as const),
        ),
        paged: fc.noShrink(fc.boolean()),
        key: fc.integer({ min: 1, max: 20 }),
        label: fc.string({ maxLength: 8 }),
      }),
      runs: 8,
      fixedSeeds: [2612],
      states: profiles.map((entry) => profile({ ...entry, key: 1, label: `` })),
      constructed: profiles.map((entry) => ({
        name: profile({ ...entry, key: 1, label: `` }),
        enters: [profile({ ...entry, key: 1, label: `` })],
        build: (history: CausalOutageHistory) => ({ ...history, ...entry }),
      })),
    },
    model: causalOutageModel,
    driver: (history, observe) => execute(history, observe),
    reached: (history, trace) => {
      const recording = trace[0]?.value as CausalOutageRecording | undefined
      return recording ? causalOutageReached(history, recording) : []
    },
    check: (history, trace) =>
      checkCausalOutage(history, trace[0]?.value as CausalOutageRecording),
    // These judge the same raw recording. Five-failure controls remain blocked
    // if unchanged production already loses the newer outage; that is not a
    // calibration kill. The four-failure neighbor supplies independent clean
    // controls for reset, original receipt attribution and final recovery.
    calibrations: [
      ...(
        [
          `transient health`,
          `later observation failure`,
          `transient health then later observation failure`,
        ] as const
      ).map((fault) => ({
        name: `actual receiving fault: ${fault}`,
        law:
          fault === `later observation failure`
            ? `causal outage receiving reach`
            : `causal outage retention`,
        history: {
          constructed: profile({
            hold: `application`,
            laterFailures: 4,
            errorValues: `distinct`,
            paged: false,
            key: 1,
            label: ``,
          }),
        },
        driver: async (
          history: CausalOutageHistory,
          observe: (checkpoint: string, value: unknown) => void,
        ) => execute(history, observe, fault),
      })),

      // Receiver faults. A failed durable read keeps outage A's public facts
      // and announcements, so the missing durable cut, not a lost frame or an
      // absent cut, decides. A failed health unsubscribe is reported, alone or
      // beside that body failure, and never outranks an observed violation.
      {
        name: `actual receiving fault: durable read failure at outage A`,
        law: `causal outage receiving reach`,
        difference: `outage A: the later durable observation is missing`,
        history: { constructed: receiverFaultHistory },
        driver: async (
          history: CausalOutageHistory,
          observe: (checkpoint: string, value: unknown) => void,
        ) => execute(history, observe, `durable read failure at outage A`),
      },
      {
        name: `actual receiving fault: unsubscribe failure`,
        law: `causal outage receiving cleanup`,
        difference: `Authored causal outage health unsubscribe failure`,
        history: { constructed: receiverFaultHistory },
        driver: async (
          history: CausalOutageHistory,
          observe: (checkpoint: string, value: unknown) => void,
        ) => execute(history, observe, `unsubscribe failure`),
      },
      {
        name: `actual receiving fault: unsubscribe failure beside the durable read failure`,
        law: `causal outage receiving cleanup`,
        difference:
          /Authored causal outage health unsubscribe failure.*Receiving body failed after outage A public\/source capture.*Authored causal outage durable read failure at outage A/s,
        history: { constructed: receiverFaultHistory },
        driver: async (
          history: CausalOutageHistory,
          observe: (checkpoint: string, value: unknown) => void,
        ) =>
          execute(
            history,
            observe,
            `durable read failure at outage A then unsubscribe failure`,
          ),
      },
      {
        name: `an observed retention violation outranks the unsubscribe failure`,
        law: `causal outage retention`,
        difference: `lost a causally newer report`,
        history: {
          constructed: profile({
            hold: `application`,
            laterFailures: 5,
            errorValues: `distinct`,
            paged: false,
            key: 1,
            label: ``,
          }),
        },
        driver: async (
          history: CausalOutageHistory,
          observe: (checkpoint: string, value: unknown) => void,
        ) =>
          execute(history, observe, `unsubscribe failure`, (recording) => ({
            ...recording,
            trace: recording.trace.map((cut) =>
              cut.phase === `U1 applied`
                ? { ...cut, frame: { present: false, entries: [] } }
                : cut,
            ),
          })),
      },
      // The bookkeeping also records an already applied duplicate receipt for
      // U1's held batch. The original stays the hold's identity, so a duplicate
      // that replaces it after the hold changes the establishing receipt. A
      // bookkeeping that let the duplicate substitute at once would instead
      // fail the U1-held hold, under another law.
      {
        name: `a duplicate held receipt replaces the original after the hold`,
        law: `causal outage receiving reach`,
        difference: `later failures: the establishing U1 receipt changed after the hold`,
        history: { constructed: receiverFaultHistory },
        driver: async (
          history: CausalOutageHistory,
          observe: (checkpoint: string, value: unknown) => void,
        ) =>
          execute(history, observe, `duplicate held receipt`, (recording) => ({
            ...recording,
            trace: recording.trace.map((cut) => {
              const duplicate = cut.receipts
                ?.filter(({ response }) => response === `U1`)
                .at(-1)
              if (cut.phase !== `later failures` || !duplicate) return cut
              const { response: _response, ...receipt } = duplicate
              return { ...cut, u1: receipt }
            }),
          })),
      },
      ...(
        [
          `early U2`,
          `changed receipt`,
          `missing framing`,
          `missing fetch identity`,
          `later receipt applied`,
          `later receipt accepted`,
        ] as const
      ).map((fault) => ({
        name: `actual causal overlap loses ${fault}`,
        law:
          fault === `later receipt applied` ||
          fault === `later receipt accepted`
            ? `causal outage hold fidelity`
            : `causal outage receiving reach`,
        history: {
          constructed: profile({
            hold: `acceptance`,
            laterFailures: 4,
            errorValues: `distinct`,
            paged: true,
            key: 1,
            label: ``,
          }),
        },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          corruptCausalTrace(trace, (cut) => {
            if (cut.phase !== `later failures`) return cut
            if (fault === `early U2`) return { ...cut, u2Received: true }
            if (fault === `missing framing`)
              return { ...cut, u1Framing: [`complete`] }
            if (fault === `missing fetch identity`)
              return { ...cut, fetchValuesSame: undefined }
            if (!cut.u1) return cut
            return {
              ...cut,
              u1: {
                ...cut.u1,
                ...(fault === `changed receipt` ? { id: cut.u1.id + 1 } : {}),
                ...(fault === `later receipt applied`
                  ? { applied: `fulfilled` as const }
                  : {}),
                ...(fault === `later receipt accepted`
                  ? { accepted: `fulfilled` as const }
                  : {}),
              },
            }
          }),
      })),
      ...([`applied`, `acceptance pending`, `optimistic settled`] as const).map(
        (fault) => ({
          name: `actual application hold loses ${fault}`,
          law: `causal outage hold fidelity`,
          history: {
            constructed: profile({
              hold: `application`,
              laterFailures: 4,
              errorValues: `distinct`,
              paged: true,
              key: 1,
              label: ``,
            }),
          },
          corrupt: (trace: ReadonlyArray<Observation>) =>
            corruptCausalTrace(trace, (cut) => {
              if (cut.phase !== `later failures` || !cut.u1) return cut
              if (fault === `optimistic settled`)
                return { ...cut, optimisticPersisting: false }
              return {
                ...cut,
                u1: {
                  ...cut.u1,
                  ...(fault === `applied`
                    ? { applied: `fulfilled` as const }
                    : { accepted: `pending` as const }),
                },
              }
            }),
        }),
      ),
      {
        name: `the actual changed public frame has no announcement`,
        law: `causal outage health announcements`,
        history: {
          constructed: profile({
            hold: `application`,
            laterFailures: 4,
            errorValues: `distinct`,
            paged: false,
            key: 1,
            label: ``,
          }),
        },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          corruptCausalTrace(trace, (cut) =>
            cut.phase === `outage A` ? { ...cut, healthEvents: [] } : cut,
          ),
      },
      {
        name: `accepted U1 did not reset the four-failure neighbor`,
        law: `causal outage deciding cause`,
        history: {
          constructed: profile({
            hold: `application`,
            laterFailures: 4,
            errorValues: `distinct`,
            paged: false,
            key: 1,
            label: ``,
          }),
        },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          corruptCausalTrace(trace, (cut) =>
            cut.phase === `later failures`
              ? { ...cut, reports: [...cut.reports, `B`] }
              : cut,
          ),
      },
      {
        name: `older application clears the newer outage`,
        law: `causal outage retention`,
        history: {
          constructed: profile({
            hold: `application`,
            laterFailures: 5,
            errorValues: `reused`,
            paged: false,
            key: 1,
            label: ``,
          }),
        },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          corruptCausalTrace(trace, (cut) =>
            cut.phase === `U1 applied`
              ? { ...cut, frame: { present: false, entries: [] } }
              : cut,
          ),
      },
      {
        name: `retained outage cause is a clone`,
        law: `causal outage retention`,
        history: {
          constructed: profile({
            hold: `application`,
            laterFailures: 5,
            errorValues: `distinct`,
            paged: false,
            key: 1,
            label: ``,
          }),
        },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          corruptCausalTrace(trace, (cut) =>
            cut.phase === `U1 applied`
              ? {
                  ...cut,
                  frame: {
                    ...cut.frame,
                    value: `unknown`,
                    entries: cut.frame.entries.map((entry) => ({
                      ...entry,
                      value: `unknown`,
                    })),
                  },
                }
              : cut,
          ),
      },
      {
        name: `retained reused value gets a new timestamp`,
        law: `causal outage frame fidelity`,
        history: {
          constructed: profile({
            hold: `application`,
            laterFailures: 5,
            errorValues: `reused`,
            paged: false,
            key: 1,
            label: ``,
          }),
        },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          corruptCausalTrace(trace, (cut) =>
            cut.phase === `U1 applied`
              ? {
                  ...cut,
                  frame: {
                    ...cut.frame,
                    at: (cut.frame.at ?? 0) + 1,
                    entries: cut.frame.entries.map((entry) => ({
                      ...entry,
                      at: entry.at + 1,
                    })),
                  },
                }
              : cut,
          ),
      },
      {
        name: `open distinct outage frame changes order`,
        law: `causal outage retention`,
        history: {
          constructed: profile({
            hold: `acceptance`,
            laterFailures: 5,
            errorValues: `distinct`,
            paged: false,
            key: 1,
            label: ``,
          }),
        },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          corruptCausalTrace(trace, (cut) =>
            cut.phase === `later failures`
              ? {
                  ...cut,
                  frame: {
                    ...cut.frame,
                    entries: [...cut.frame.entries].reverse(),
                  },
                }
              : cut,
          ),
      },
      {
        name: `applied U2 retains the old outage`,
        law: `causal outage retention`,
        history: {
          constructed: profile({
            hold: `application`,
            laterFailures: 4,
            errorValues: `distinct`,
            paged: false,
            key: 1,
            label: ``,
          }),
        },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          corruptCausalTrace(trace, (cut, recording) =>
            cut.phase === `U2 applied`
              ? { ...cut, frame: recording.trace[0]!.frame }
              : cut,
          ),
      },
      {
        name: `held U1 receipt is only an empty reservation`,
        law: `causal outage receiving reach`,
        history: {
          constructed: profile({
            hold: `acceptance`,
            laterFailures: 4,
            errorValues: `distinct`,
            paged: true,
            key: 1,
            label: ``,
          }),
        },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          corruptCausalTrace(trace, (cut) =>
            cut.phase === `U1 held` && cut.u1
              ? { ...cut, u1: { ...cut.u1, writes: 0 } }
              : cut,
          ),
      },
      {
        name: `hold precedes U1 completed response receipt`,
        law: `causal outage receiving reach`,
        history: {
          constructed: profile({
            hold: `acceptance`,
            laterFailures: 4,
            errorValues: `distinct`,
            paged: true,
            key: 1,
            label: ``,
          }),
        },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          corruptCausalTrace(trace, (cut) =>
            cut.phase === `U1 held` && cut.u1
              ? {
                  ...cut,
                  u1Received: false,
                  u1: { ...cut.u1, completedResponseReceived: false },
                }
              : cut,
          ),
      },
      {
        name: `establishing receipt applies during its real hold`,
        law: `causal outage hold fidelity`,
        history: {
          constructed: profile({
            hold: `application`,
            laterFailures: 4,
            errorValues: `distinct`,
            paged: false,
            key: 1,
            label: ``,
          }),
        },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          corruptCausalTrace(trace, (cut) =>
            cut.phase === `U1 held` && cut.u1
              ? { ...cut, u1: { ...cut.u1, applied: `fulfilled` } }
              : cut,
          ),
      },
      {
        name: `older application restores the earlier cause`,
        law: `causal outage retention`,
        history: {
          constructed: profile({
            hold: `application`,
            laterFailures: 5,
            errorValues: `distinct`,
            paged: false,
            key: 1,
            label: ``,
          }),
        },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          corruptCausalTrace(trace, (cut, recording) =>
            cut.phase === `U1 applied`
              ? { ...cut, frame: recording.trace[0]!.frame }
              : cut,
          ),
      },
      // The application hold must hold at both held cuts. A correct
      // later-failures projection cannot stand in for the U1-held cut.
      ...([`acceptance pending`, `optimistic settled`] as const).map(
        (fault) => ({
          name: `actual application hold loses ${fault} at U1 held`,
          law: `causal outage hold fidelity`,
          history: {
            constructed: profile({
              hold: `application`,
              laterFailures: 4,
              errorValues: `distinct`,
              paged: true,
              key: 1,
              label: ``,
            }),
          },
          corrupt: (trace: ReadonlyArray<Observation>) =>
            corruptCausalTrace(trace, (cut) => {
              if (cut.phase !== `U1 held` || !cut.u1) return cut
              return fault === `optimistic settled`
                ? { ...cut, optimisticPersisting: false }
                : { ...cut, u1: { ...cut.u1, accepted: `pending` as const } }
            }),
        }),
      ),
      ...(
        [
          [`retained timestamp`, `changed its original frame timestamp`],
          [`problem timestamp`, `problem timestamp differs`],
          [`nonfinite`, `lost its first-report timestamp`],
        ] as const
      ).map(([fault, difference]) => ({
        name: `the clock renaming keeps a ${fault} fault visible`,
        law: `causal outage frame fidelity`,
        difference,
        history: {
          constructed: profile({
            hold: `application`,
            laterFailures: 5,
            errorValues: `reused`,
            paged: true,
            key: 1,
            label: ``,
          }),
        },
        driver: async (
          history: CausalOutageHistory,
          observe: (checkpoint: string, value: unknown) => void,
        ) => execute(history, observe, undefined, corruptRawFrame(fault)),
      })),
      {
        name: `the later response clears B before its rows publish`,
        law: `causal outage source application`,
        difference: `cleared the outage before its received rows published`,
        history: {
          constructed: profile({
            hold: `application`,
            laterFailures: 5,
            errorValues: `distinct`,
            paged: false,
            key: 1,
            label: ``,
          }),
        },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          corruptCausalTrace(trace, (cut, recording) =>
            cut.phase === `U2 applied`
              ? {
                  ...cut,
                  healthEvents: cut.healthEvents.map((event) =>
                    event.frame.entries.length
                      ? event
                      : { ...event, rows: recording.trace[3]!.rows },
                  ),
                }
              : cut,
          ),
      },
      // Missing later completion never replaces an observed violation: the
      // judged prefix decides, whether it ends at a cut or in trailing
      // announcements before a later body failure.
      {
        name: `an observed retention violation outranks missing U2 completion`,
        law: `causal outage retention`,
        difference: `lost a causally newer report`,
        history: {
          constructed: profile({
            hold: `application`,
            laterFailures: 5,
            errorValues: `reused`,
            paged: true,
            key: 1,
            label: ``,
          }),
        },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          corruptCausalRecording(trace, (recording) => ({
            ...recording,
            trace: recording.trace
              .filter((cut) => cut.phase !== `U2 applied`)
              .map((cut) =>
                cut.phase === `U1 applied`
                  ? { ...cut, frame: { present: false, entries: [] } }
                  : cut,
              ),
          })),
      },
      {
        name: `a trailing transient clear outranks the later body failure`,
        law: `causal outage retention`,
        difference: `outside the permitted response/application order`,
        history: {
          constructed: profile({
            hold: `application`,
            laterFailures: 5,
            errorValues: `reused`,
            paged: true,
            key: 1,
            label: ``,
          }),
        },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          corruptCausalRecording(trace, (recording) => ({
            ...recording,
            trace: recording.trace.slice(0, 3),
            tail: {
              phase: `U1 applied`,
              healthEvents: [
                announcement(recording.trace[3]!, {
                  present: false,
                  entries: [],
                }),
              ],
            },
            bodyFailure: `Authored receiving failure before the U1 applied cut`,
          })),
      },
    ],
    timeout: 120_000,
  })
}
