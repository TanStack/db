import { describe, expect, it } from 'vitest'
import { pass } from '../../db/tests/oracle-property'
import { sourceHeadViolation } from '../../browser-db-sqlite-persistence/tests/electric-convergence-oracle'
import {
  checkElectricGuardedAdmission,
  electricAdmissionPlan,
} from './electric-guarded-admission-oracle'
import type {
  ElectricAdmissionPlan,
  ElectricGuardedAdmissionCut,
  ElectricGuardedAdmissionTrace,
} from './electric-guarded-admission-oracle'

// Ordinary checker diagnostics, not product coverage. The previous source-head
// comparison intentionally observes only rows/status/stopped error. These
// corruptions show precisely why it cannot establish outage or preload cuts.
function acceptedTrace(
  plan: ElectricAdmissionPlan,
): ElectricGuardedAdmissionTrace {
  const initial: ElectricGuardedAdmissionCut = {
    checkpoint: `initial`,
    rows: [plan.initial],
    durableRows: [plan.initial],
    status: plan.first ? `loading` : `ready`,
    preload: plan.first ? `pending` : `fulfilled`,
    replica: `default`,
    sourceAborted: false,
    pages: 0,
    attempts: [],
    txid: `pending`,
    match: `pending`,
    publications: [],
    sourceCompletion: [],
    errorFrame: { present: false, causeMatchesSource: false, entries: [] },
    outageFrame: { present: false, causeMatchesSource: false, entries: [] },
    preloadMatchesAcceptance: false,
    healthErrorMatchesPreload: false,
  }
  const marker = `attempt:${plan.history.key}:${plan.attemptStatuses.length}`
  const outageFrame = {
    present: true,
    causeMatchesSource: true,
    marker,
    at: 11,
    entries: [{ causeMatchesSource: true, marker, at: 11 }],
  }
  return [
    initial,
    ...(plan.failures
      ? [
          {
            ...initial,
            checkpoint: `outage` as const,
            failureStatus: 507,
            attempts: plan.attemptStatuses,
            outageFrame,
          },
        ]
      : []),
    {
      ...initial,
      checkpoint: `held`,
      guardResult: `pending`,
      sourceAborted: plan.aborted,
      ...(plan.failures ? { outageFrame } : {}),
    },
    {
      ...initial,
      checkpoint: `admission`,
      guardResult: `accepted`,
      rows: [plan.candidate],
      durableRows: [plan.candidate],
      pages: plan.history.paged ? 2 : 1,
    },
    {
      ...initial,
      checkpoint: `settled`,
      status: `ready`,
      preload: `fulfilled`,
      pages: plan.history.paged ? 2 : 1,
      rows: [plan.candidate],
      durableRows: [plan.candidate],
      ...(plan.aborted ? { errorName: `StreamAbortedError` } : {}),
      sourceCompletion: [{ event: `mark ready` }],
      ...(plan.aborted
        ? {
            errorFrame: {
              present: true,
              causeMatchesSource: true,
              at: 19,
              entries: [{ causeMatchesSource: true, at: 19 }],
            },
          }
        : {}),
    },
  ]
}

describe(`Electric admission comparison diagnostics`, () => {
  it.each([
    `Partial update has no established baseline`,
    `A source row is absent`,
  ])(`permits terminal partial refusal wording: %s`, (message) => {
    const plan = electricAdmissionPlan({
      scenario: `partial unseen update after ready`,
      key: 3,
      label: `wording`,
      paged: false,
    })
    const initial = acceptedTrace(plan)[0]!
    const trace: ElectricGuardedAdmissionTrace = [
      initial,
      {
        ...initial,
        checkpoint: `settled`,
        pages: 1,
        errorName: `Error`,
        errorMessage: message,
        sourceCompletion: [{ event: `source failed` }],
        errorFrame: {
          present: true,
          causeMatchesSource: true,
          at: 17,
          entries: [{ causeMatchesSource: true, at: 17 }],
        },
      },
    ]
    expect(checkElectricGuardedAdmission(plan, trace)).toEqual(pass)
  })

  it(`requires the loading error and preload to preserve their acceptance cause`, () => {
    const plan = electricAdmissionPlan({
      scenario: `aborted first load then refused guard`,
      key: 4,
      label: `cause`,
      paged: false,
    })
    const initial = acceptedTrace(plan)[0]!
    const errorFrame = {
      present: true,
      causeMatchesSource: true,
      at: 21,
      entries: [{ causeMatchesSource: true, at: 21 }],
    }
    const trace: ElectricGuardedAdmissionTrace = [
      initial,
      {
        ...initial,
        checkpoint: `held`,
        sourceAborted: true,
        guardResult: `pending`,
      },
      {
        ...initial,
        checkpoint: `admission`,
        sourceAborted: true,
        rows: [plan.peer],
        durableRows: [plan.peer],
        guardResult: `SYNC_SOURCE_POSITION_CHANGED`,
      },
      {
        ...initial,
        checkpoint: `settled`,
        sourceAborted: true,
        pages: 1,
        rows: [plan.peer],
        durableRows: [plan.peer],
        status: `error`,
        preload: `rejected`,
        preloadCode: `SYNC_SOURCE_POSITION_CHANGED`,
        errorFrame,
        preloadMatchesAcceptance: true,
        healthErrorMatchesPreload: true,
        sourceCompletion: [{ event: `rejected`, writes: 2 }],
      },
    ]
    expect(checkElectricGuardedAdmission(plan, trace)).toEqual(pass)
    for (const changed of [
      { errorFrame: { ...errorFrame, present: false } },
      { errorFrame: { ...errorFrame, causeMatchesSource: false } },
      { preloadMatchesAcceptance: false },
      { healthErrorMatchesPreload: false },
    ]) {
      const wrong = trace.map((cut) =>
        cut.checkpoint === `settled` ? { ...cut, ...changed } : cut,
      )
      expect(checkElectricGuardedAdmission(plan, wrong)).toMatchObject({
        kind: `violation`,
        law: `first guarded acceptance cause fidelity`,
      })
    }
  })
  it(`distinguishes a retained outage from correct settled source rows`, () => {
    const plan = electricAdmissionPlan({
      scenario: `reported outage then accepted guard`,
      key: 1,
      label: `health`,
      paged: false,
    })
    const trace = acceptedTrace(plan)
    expect(checkElectricGuardedAdmission(plan, trace)).toEqual(pass)
    const wrong = trace.map((cut) =>
      cut.checkpoint === `settled` ? { ...cut, failureStatus: 507 } : cut,
    )
    const final = wrong.at(-1)!
    expect(
      sourceHeadViolation([plan.candidate], {
        durableRows: final.durableRows,
        tabs: [{ status: final.status, rows: final.rows }],
      }),
    ).toBeUndefined()
    expect(checkElectricGuardedAdmission(plan, wrong)).not.toEqual(pass)
  })

  it(`requires the first preload to settle at its deciding acceptance`, () => {
    const plan = electricAdmissionPlan({
      scenario: `aborted first load then accepted guard`,
      key: 2,
      label: `gate`,
      paged: false,
    })
    const trace = acceptedTrace(plan)
    expect(checkElectricGuardedAdmission(plan, trace)).toEqual(pass)
    const wrong = trace.map((cut) =>
      cut.checkpoint === `settled`
        ? { ...cut, preload: `pending` as const }
        : cut,
    )
    expect(checkElectricGuardedAdmission(plan, wrong)).not.toEqual(pass)
  })
})
