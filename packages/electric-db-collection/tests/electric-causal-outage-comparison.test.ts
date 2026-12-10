import { expect, it } from 'vitest'
import { projectCausalOutageTimestamps } from './electric-causal-outage-timestamps'
import {
  causalOutageReached,
  causalOutageRows,
  checkCausalOutage,
} from './electric-causal-outage-oracle'
import type {
  CausalOutageCut,
  CausalOutageHealthEvent,
  CausalOutageHistory,
  CausalOutageRecording,
  CausalOutageValue,
} from './electric-causal-outage-oracle'

function publicEvent(
  cut: CausalOutageCut,
  frame = cut.frame,
): CausalOutageHealthEvent {
  return {
    rows: cut.rows.map((row) => ({ ...row })),
    status: cut.status,
    terminalError: cut.terminalError,
    frame: { ...frame, entries: frame.entries.map((entry) => ({ ...entry })) },
    reports: [...cut.reports],
    failuresRejected: { ...cut.failuresRejected },
    u1Received: cut.u1Received,
    u2Received: cut.u2Received,
  }
}

// Checker controls only: these authored observations do not establish a real
// hold or provider reach. Actual receiving campaigns supply that evidence.
function lawfulRecording(history: CausalOutageHistory): CausalOutageRecording {
  const rows = causalOutageRows(history)
  const a: CausalOutageValue = history.errorValues === `reused` ? `shared` : `A`
  const b: CausalOutageValue = history.errorValues === `reused` ? `shared` : `B`
  const before = [{ value: a, at: 11 }]
  const later =
    history.laterFailures === 4 || a === b
      ? before
      : [...before, { value: b, at: 22 }]
  const retained =
    history.laterFailures === 4 ? [] : [{ value: b, at: a === b ? 11 : 22 }]
  const phases = [
    `outage A`,
    `U1 held`,
    `later failures`,
    `U1 applied`,
    `U2 applied`,
  ] as const
  const recording: CausalOutageRecording = {
    cleanupErrors: [],
    trace: phases.map((phase) => {
      const held = phase === `U1 held` || phase === `later failures`
      const entries =
        phase === `U2 applied`
          ? []
          : phase === `U1 applied`
            ? retained
            : phase === `later failures`
              ? later
              : before
      const current =
        phase === `U2 applied`
          ? rows.recovery
          : phase === `U1 applied`
            ? rows.older
            : rows.initial
      const reports =
        [`outage A`, `U1 held`].includes(phase) || history.laterFailures === 4
          ? [a]
          : [a, b]
      return {
        phase,
        rows: [current],
        durableRows: [
          held && history.hold === `application` ? rows.older : current,
        ],
        status: `ready`,
        terminalError: false,
        frame: {
          present: entries.length > 0,
          value: entries.at(-1)?.value,
          at: entries.at(-1)?.at,
          entries: entries.map((entry) => ({ ...entry })),
        },
        reports,
        failuresRejected: {
          A: 5,
          B: [`later failures`, `U1 applied`, `U2 applied`].includes(phase)
            ? history.laterFailures
            : 0,
        },
        healthEvents: [],
        laterFailuresProcessed: [
          `later failures`,
          `U1 applied`,
          `U2 applied`,
        ].includes(phase)
          ? history.laterFailures
          : 0,
        holdEntered: phase !== `outage A`,
        optimisticPersisting: held && history.hold === `application`,
        u1Received: phase !== `outage A`,
        u2Received: phase === `U2 applied`,
        u1Framing:
          phase === `outage A`
            ? []
            : history.paged
              ? [`partial`, `complete`]
              : [`complete`],
        fetchValuesSame: [
          `later failures`,
          `U1 applied`,
          `U2 applied`,
        ].includes(phase)
          ? history.errorValues === `reused`
          : undefined,
        u1:
          phase === `outage A`
            ? undefined
            : {
                id: 2,
                writes: history.paged ? 2 : 1,
                completedResponseReceived: true,
                accepted:
                  held && history.hold === `acceptance`
                    ? `pending`
                    : `fulfilled`,
                applied: held ? `pending` : `fulfilled`,
              },
        u2:
          phase === `U2 applied`
            ? {
                id: 3,
                writes: 1,
                completedResponseReceived: true,
                accepted: `fulfilled`,
                applied: `fulfilled`,
              }
            : undefined,
      }
    }),
  }
  for (const [index, cut] of recording.trace.entries()) {
    const previous = recording.trace[index - 1]?.frame ?? {
      present: false,
      entries: [],
    }
    if (JSON.stringify(previous) !== JSON.stringify(cut.frame))
      cut.healthEvents.push(publicEvent(cut))
  }
  return recording
}

it(`permits lawful distinct and reused frames at both threshold sides and real hold projections`, () => {
  for (const hold of [`acceptance`, `application`] as const)
    for (const laterFailures of [4, 5] as const)
      for (const errorValues of [`distinct`, `reused`] as const)
        for (const paged of [false, true]) {
          const history = {
            hold,
            laterFailures,
            errorValues,
            paged,
            key: 1,
            label: `checker`,
          }
          expect(
            checkCausalOutage(history, lawfulRecording(history)),
          ).toMatchObject({ kind: `pass` })
          expect(
            causalOutageReached(history, lawfulRecording(history)),
          ).toMatchObject({ length: 1 })
        }
})

const repeated: CausalOutageHistory = {
  hold: `application`,
  laterFailures: 5,
  errorValues: `reused`,
  paged: true,
  key: 1,
  label: `same value`,
}

it(`rejects clearing the newer report when the same Error value is reused`, () => {
  const recording = lawfulRecording(repeated)
  recording.trace[3]!.frame = { present: false, entries: [] }
  expect(checkCausalOutage(repeated, recording)).toMatchObject({
    kind: `violation`,
    checkpoint: `U1 applied`,
    law: `causal outage retention`,
  })
})

it(`keeps the reused value's original timestamp after the older occurrence retires`, () => {
  const recording = lawfulRecording(repeated)
  recording.trace[3]!.frame = {
    present: true,
    value: `shared`,
    at: 22,
    entries: [{ value: `shared`, at: 22 }],
  }
  expect(checkCausalOutage(repeated, recording)).toMatchObject({
    kind: `violation`,
    checkpoint: `U1 applied`,
    law: `causal outage frame fidelity`,
  })
})

it(`requires the held positive-write receipt to follow the completed U1 response`, () => {
  for (const fault of [`empty reservation`, `incomplete page`] as const) {
    const recording = lawfulRecording(repeated)
    const receipt = recording.trace[1]!.u1!
    if (fault === `empty reservation`) receipt.writes = 0
    else receipt.completedResponseReceived = false
    expect(checkCausalOutage(repeated, recording)).toMatchObject({
      kind: `violation`,
      checkpoint: `receiving premise`,
      law: `causal outage receiving reach`,
    })
  }
})

it(`requires U2 to be absent until its authored later response`, () => {
  const recording = lawfulRecording(repeated)
  recording.trace[1]!.u2Received = true
  expect(checkCausalOutage(repeated, recording)).toMatchObject({
    kind: `violation`,
    law: `causal outage receiving reach`,
  })
})

it(`retains the same completed positive-write U1 receipt while later failures occur`, () => {
  for (const fault of [`empty`, `unreceived`, `different receipt`] as const) {
    const recording = lawfulRecording(repeated)
    const receipt = recording.trace[2]!.u1!
    if (fault === `empty`) receipt.writes = 0
    else if (fault === `unreceived`) receipt.completedResponseReceived = false
    else receipt.id++
    expect(checkCausalOutage(repeated, recording)).toMatchObject({
      kind: `violation`,
      law: `causal outage receiving reach`,
    })
  }
})

it(`keeps an observed retention violation when later completion is missing`, () => {
  const recording = lawfulRecording(repeated)
  recording.trace[3]!.frame = { present: false, entries: [] }
  recording.trace.pop()
  expect(checkCausalOutage(repeated, recording)).toMatchObject({
    kind: `violation`,
    checkpoint: `U1 applied`,
    law: `causal outage retention`,
  })
})

it(`requires measured provider framing rather than the history's framing label`, () => {
  const recording = lawfulRecording(repeated)
  for (const cut of recording.trace)
    if (cut.u1Received) cut.u1Framing = [`complete`]
  expect(checkCausalOutage(repeated, recording)).toMatchObject({
    kind: `violation`,
    law: `causal outage receiving reach`,
  })
})

it(`does not claim an application hold whose original receipts already applied`, () => {
  const recording = lawfulRecording(repeated)
  for (const cut of recording.trace)
    if (cut.phase === `U1 held` || cut.phase === `later failures`)
      cut.u1!.applied = `fulfilled`
  expect(causalOutageReached(repeated, recording)).toMatchObject({ length: 0 })
})

it(`does not claim acceptance reach after that establishing receipt was accepted`, () => {
  const history = { ...repeated, hold: `acceptance` as const }
  const recording = lawfulRecording(history)
  for (const cut of recording.trace)
    if (cut.phase === `U1 held` || cut.phase === `later failures`)
      cut.u1!.accepted = `fulfilled`
  expect(causalOutageReached(history, recording)).toMatchObject({ length: 0 })
})

it(`omits reach when measured framing, receipt, identity or response-order facts are absent`, () => {
  for (const fault of [`framing`, `receipt`, `identity`, `U2 order`] as const) {
    const recording = lawfulRecording(repeated)
    const later = recording.trace[2]!
    if (fault === `framing`) later.u1Framing = [`complete`]
    else if (fault === `receipt`) later.u1!.id++
    else if (fault === `identity`) later.fetchValuesSame = undefined
    else later.u2Received = true
    expect(causalOutageReached(repeated, recording)).toMatchObject({
      length: 0,
    })
  }
})

it(`rejects a transient clear and re-report hidden by the settled U1 frame`, () => {
  const recording = lawfulRecording(repeated)
  const cut = recording.trace[3]!
  cut.healthEvents = [
    publicEvent(cut, { present: false, entries: [] }),
    publicEvent(cut),
  ]
  expect(checkCausalOutage(repeated, recording)).toMatchObject({
    kind: `violation`,
    checkpoint: `U1 applied health:change`,
    law: `causal outage retention`,
  })
})

it(`requires an announcement when the public failure frame changes`, () => {
  const recording = lawfulRecording(repeated)
  recording.trace[0]!.healthEvents = []
  expect(checkCausalOutage(repeated, recording)).toMatchObject({
    kind: `violation`,
    law: `causal outage health announcements`,
  })
})

it(`rejects a public recovery before the later response's rows are published`, () => {
  const recording = lawfulRecording(repeated)
  recording.trace[4]!.healthEvents[0]!.rows = recording.trace[3]!.rows
  expect(checkCausalOutage(repeated, recording)).toMatchObject({
    kind: `violation`,
    checkpoint: `U2 applied health:change`,
    law: `causal outage source application`,
  })
})

it(`judges finite trailing health events before a later body failure`, () => {
  const recording = lawfulRecording(repeated)
  const cut = recording.trace[3]!
  recording.trace = recording.trace.slice(0, 3)
  recording.tail = {
    phase: `U1 applied`,
    healthEvents: [publicEvent(cut, { present: false, entries: [] })],
  }
  recording.bodyFailure = `injected later U1 observation failure`
  expect(checkCausalOutage(repeated, recording)).toMatchObject({
    kind: `violation`,
    checkpoint: `U1 applied health:change`,
    law: `causal outage retention`,
  })
})

it(`permits announcement stutter and callbacks before receipt Promise continuations run`, () => {
  const history: CausalOutageHistory = { ...repeated, errorValues: `distinct` }
  const recording = lawfulRecording(history)
  const later = recording.trace[2]!
  const before = publicEvent(later, recording.trace[1]!.frame)
  later.healthEvents = [before, { ...before }, ...later.healthEvents]
  // Public base rows, rather than asynchronous receipt.then bookkeeping,
  // justify a legitimate clear during the actual publication callback.
  expect(checkCausalOutage(history, recording)).toMatchObject({ kind: `pass` })
})

it(`preserves a finite announcement violation when the later durable read is missing`, () => {
  const recording = lawfulRecording(repeated)
  const cut = recording.trace[3]!
  cut.healthEvents = [
    publicEvent(cut, { present: false, entries: [] }),
    publicEvent(cut),
  ]
  recording.trace[4]!.durableRows = undefined
  recording.bodyFailure = `Authored failure after the final existing durable read`
  expect(checkCausalOutage(repeated, recording)).toMatchObject({
    kind: `violation`,
    checkpoint: `U1 applied health:change`,
    law: `causal outage retention`,
  })
})

it(`does not accept a safe prefix whose later durable read failed`, () => {
  const recording = lawfulRecording(repeated)
  recording.trace[4]!.durableRows = undefined
  recording.bodyFailure = `Authored failure after the final existing durable read`
  expect(checkCausalOutage(repeated, recording)).toMatchObject({
    kind: `violation`,
    checkpoint: `receiving premise`,
    law: `causal outage receiving reach`,
  })
})

it(`requires application hold reach at both held cuts rather than one correct projection`, () => {
  for (const phase of [`U1 held`, `later failures`] as const) {
    for (const fault of [
      `applied`,
      `acceptance pending`,
      `optimistic settled`,
    ] as const) {
      const recording = lawfulRecording(repeated)
      const cut = recording.trace.find((entry) => entry.phase === phase)!
      if (fault === `applied`) cut.u1!.applied = `fulfilled`
      else if (fault === `acceptance pending`) cut.u1!.accepted = `pending`
      else cut.optimisticPersisting = false
      expect(causalOutageReached(repeated, recording)).toMatchObject({
        length: 0,
      })
      expect(checkCausalOutage(repeated, recording)).toMatchObject({
        kind: `violation`,
        law: `causal outage hold fidelity`,
      })
    }
  }
})

it(`compares timestamp relationships across different clock origins and elapsed gaps`, () => {
  const history: CausalOutageHistory = { ...repeated, errorValues: `distinct` }
  const original = lawfulRecording(history)
  const before = structuredClone(original)
  const later = structuredClone(original)
  for (const cut of later.trace) {
    for (const frame of [
      cut.frame,
      ...cut.healthEvents.map((event) => event.frame),
    ]) {
      if (frame.at !== undefined) frame.at = 1_000_000 + frame.at ** 2
      for (const entry of frame.entries) entry.at = 1_000_000 + entry.at ** 2
    }
  }
  const projected = projectCausalOutageTimestamps(original)
  expect(projected).toEqual(projectCausalOutageTimestamps(later))
  expect(original).toEqual(before)
  expect(projectCausalOutageTimestamps(projected)).toEqual(projected)
  expect(checkCausalOutage(history, projected)).toMatchObject({ kind: `pass` })
})

it.each([
  `retained timestamp`,
  `problem timestamp`,
  `nonfinite timestamp`,
  `transient clear`,
] as const)(
  `preserves the shared comparison's rejection of %s after timestamp projection`,
  (fault) => {
    const recording = lawfulRecording(repeated)
    const cut = recording.trace[3]!
    if (fault === `retained timestamp`) {
      cut.frame.at = 22
      cut.frame.entries[0]!.at = 22
    } else if (fault === `problem timestamp`) cut.frame.at = 22
    else if (fault === `nonfinite timestamp`) {
      cut.frame.at = Number.NaN
      cut.frame.entries[0]!.at = Number.NaN
    } else
      cut.healthEvents = [
        publicEvent(cut, { present: false, entries: [] }),
        publicEvent(cut),
      ]
    const verdict = checkCausalOutage(repeated, recording)
    expect(verdict.kind).toBe(`violation`)
    expect(
      checkCausalOutage(repeated, projectCausalOutageTimestamps(recording)),
    ).toMatchObject(verdict)
  },
)

it(`uses one timestamp renaming for all frames, health events and trailing events`, () => {
  const history: CausalOutageHistory = { ...repeated, errorValues: `distinct` }
  const recording = lawfulRecording(history)
  const last = recording.trace.pop()!
  recording.tail = { phase: `U2 applied`, healthEvents: [publicEvent(last)] }
  recording.tail.healthEvents[0]!.frame = {
    present: true,
    value: `B`,
    at: 11,
    entries: [{ value: `B`, at: 33 }],
  }
  const projected = projectCausalOutageTimestamps(recording)
  expect(projected.trace[0]!.frame.at).toBe(0)
  expect(projected.trace[2]!.frame.entries.map((entry) => entry.at)).toEqual([
    0, 1,
  ])
  expect(projected.tail!.healthEvents[0]!.frame).toMatchObject({
    at: 0,
    entries: [{ at: 2 }],
  })
  expect(checkCausalOutage(history, projected).kind).toBe(`violation`)
})
