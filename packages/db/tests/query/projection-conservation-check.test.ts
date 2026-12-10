import { describe, expect, it } from 'vitest'
import {
  checkGroupedProjection,
  checkPredicateInterval,
  checkWeightedFacade,
  groupedProjectionCuts,
  groupedProjectionModel,
  groupedProjectionState,
  predicateIntervalCuts,
  predicateIntervalModel,
  predicateIntervalState,
  weightedFacadeCuts,
  weightedFacadeModel,
  weightedFacadeState,
} from './includes-projection-conservation-check-oracle.js'
import type {
  GroupedProjectionHistory,
  PredicateIntervalHistory,
  WeightedFacadeHistory,
} from './includes-projection-conservation-check-oracle.js'
import type { Observation } from '../oracle-config.js'

// These ordinary tests calibrate the shared partial judgment. Their synthetic
// source premises and reach labels supply no production or receiving evidence.
// Each trace still uses the same model and check as its generated property.
type Delta = { value: unknown; weight: number }
type FunctionProbe = { reference: number; value: number }
const delta = (value: unknown, weight: number): Delta => ({ value, weight })
const cut = (
  checkpoint: string,
  deltas: Array<Delta>,
  functions: Array<FunctionProbe> = [],
): Observation => ({ checkpoint, value: { error: null, deltas, functions } })
const replaceCut = (
  trace: ReadonlyArray<Observation>,
  checkpoint: string,
  deltas: Array<Delta>,
) =>
  trace.map((entry) =>
    entry.checkpoint === checkpoint
      ? { ...entry, value: { ...(entry.value as object), deltas } }
      : entry,
  )

const groupedHistory: GroupedProjectionHistory = {
  shape: `nested`,
  depth: 1,
  support: 2,
  first: 0,
  step: 1,
}
const groupValue = (reference: number, group = 0) => ({ reference, group })
function groupedTrace(refresh: boolean): Array<Observation> {
  const survivor = refresh ? 1 : 0
  const probes = (references: Array<number>) =>
    references.map((reference) => ({
      reference,
      value: reference === 3 ? 1 : 0,
    }))
  return [
    cut(groupedProjectionCuts[0], [delta(groupValue(0), 1)], probes([0])),
    cut(
      groupedProjectionCuts[1],
      refresh ? [delta(groupValue(0), -1), delta(groupValue(1), 1)] : [],
      probes(refresh ? [0, 1] : [0]),
    ),
    cut(
      groupedProjectionCuts[2],
      [delta(groupValue(survivor), -1)],
      probes(refresh ? [0, 1] : [0]),
    ),
    cut(
      groupedProjectionCuts[3],
      [delta(groupValue(2), 1)],
      probes(refresh ? [0, 1, 2] : [0, 2]),
    ),
    cut(
      groupedProjectionCuts[4],
      [delta(groupValue(2), -1), delta(groupValue(3, 1), 1)],
      probes(refresh ? [0, 1, 2, 3] : [0, 2, 3]),
    ),
    cut(
      groupedProjectionCuts[5],
      [delta(groupValue(3, 1), -1)],
      probes(refresh ? [0, 1, 2, 3] : [0, 2, 3]),
    ),
    { checkpoint: `reach`, value: groupedProjectionState(groupedHistory) },
  ]
}
const judgeGrouped = (trace: ReadonlyArray<Observation>) =>
  checkGroupedProjection(
    groupedHistory,
    trace,
    groupedProjectionModel(groupedHistory),
  )

const weightedHistory: WeightedFacadeHistory = {
  operator: `plain`,
  kind: `record`,
  readsFacade: true,
  having: false,
  initial: 1,
  added: 1,
  removed: 1,
  support: 2,
}
function weightedTrace(refresh: boolean): Array<Observation> {
  const survivorCount = refresh ? 2 : 1
  const changes = [
    [delta({ count: 1 }, 2)],
    [],
    refresh
      ? [delta({ count: 1 }, -2), delta({ count: 2 }, 1)]
      : [delta({ count: 1 }, -1)],
    [delta({ count: survivorCount }, -1), delta({ count: 3 }, 1)],
    [delta({ count: 3 }, -1)],
    [delta({ count: 2 }, 2)],
    [],
    [delta({ count: 2 }, -2)],
    [delta({ count: 1 }, 2)],
  ]
  return [
    ...weightedFacadeCuts.map((checkpoint, index) =>
      cut(checkpoint, changes[index]!),
    ),
    {
      checkpoint: `changed weighted facade`,
      value: { same: true, valid: true, ready: true, count: 2 },
    },
    { checkpoint: `reach`, value: weightedFacadeState(weightedHistory) },
  ]
}
const judgeWeighted = (trace: ReadonlyArray<Observation>) =>
  checkWeightedFacade(
    weightedHistory,
    trace,
    weightedFacadeModel(weightedHistory),
  )

const predicateHistory: PredicateIntervalHistory = {
  mode: `where`,
  operator: `plain`,
  initialVisible: false,
  support: 2,
  initial: 1,
  added: 1,
}
function predicateTrace(refresh: boolean): Array<Observation> {
  const changes = [
    [],
    [],
    refresh ? [delta(1, 1)] : [],
    refresh ? [delta(1, -1)] : [],
    [delta(1, 2)],
    [],
    [delta(1, -2)],
    [],
  ]
  return [
    ...predicateIntervalCuts.map((checkpoint, index) =>
      cut(checkpoint, changes[index]!),
    ),
    {
      checkpoint: `predicate changed facade`,
      value: { same: true, valid: true, ready: true, count: 2 },
    },
    { checkpoint: `reach`, value: predicateIntervalState(predicateHistory) },
  ]
}
const judgePredicate = (trace: ReadonlyArray<Observation>) =>
  checkPredicateInterval(
    predicateHistory,
    trace,
    predicateIntervalModel(predicateHistory),
  )

// The partial judgment does not resolve whether compressed duplicate input
// allocates one or two distinct functions. Both accounts satisfy the facts it
// owns. Each reference must still have DISTINCT weight one and retire exactly.
function referenceDistinctTrace(count: 1 | 2): Array<Observation> {
  const entries = Array.from({ length: count }, (_, reference) => ({
    reference,
    count: 1,
  }))
  const allProbes: Array<FunctionProbe> = []
  const probe = (reference: number, value: number) =>
    allProbes.push({ reference, value })
  const record = (index: number, changes: Array<Delta>) =>
    cut(
      weightedFacadeCuts[index]!,
      changes,
      allProbes.map((entry) => ({ ...entry })),
    )
  for (const entry of entries) probe(entry.reference, 1)
  const initial = record(
    0,
    entries.map((entry) => delta(entry, 1)),
  )
  const growth = record(1, [])
  const partial = record(2, count === 2 ? [delta(entries[1]!, -1)] : [])
  probe(2, 3)
  const replacement = record(3, [
    delta(entries[0]!, -1),
    delta({ reference: 2, count: 3 }, 1),
  ])
  const empty = record(4, [delta({ reference: 2, count: 3 }, -1)])
  probe(3, 2)
  const restore = record(5, [delta({ reference: 3, count: 2 }, 1)])
  const shrink = record(6, [])
  const secondEmpty = record(7, [delta({ reference: 3, count: 2 }, -1)])
  probe(4, 1)
  const reentry = record(8, [delta({ reference: 4, count: 1 }, 1)])
  const history: WeightedFacadeHistory = {
    ...weightedHistory,
    operator: `distinct`,
    kind: `reference`,
  }
  return [
    initial,
    growth,
    partial,
    replacement,
    empty,
    restore,
    shrink,
    secondEmpty,
    reentry,
    {
      checkpoint: `changed weighted facade`,
      value: { same: true, valid: true, ready: true, count: 2 },
    },
    { checkpoint: `reach`, value: weightedFacadeState(history) },
  ]
}
const judgeReferenceDistinct = (trace: ReadonlyArray<Observation>) => {
  const history: WeightedFacadeHistory = {
    ...weightedHistory,
    operator: `distinct`,
    kind: `reference`,
  }
  return checkWeightedFacade(history, trace, weightedFacadeModel(history))
}

describe(`partial signed-conservation judgment`, () => {
  it.each([false, true])(`accepts grouped survivor refresh=%s`, (refresh) => {
    expect(judgeGrouped(groupedTrace(refresh)).kind).toBe(`pass`)
  })

  it.each([false, true])(`accepts weighted survivor refresh=%s`, (refresh) => {
    expect(judgeWeighted(weightedTrace(refresh)).kind).toBe(`pass`)
  })

  it.each([false, true])(`accepts predicate survivor refresh=%s`, (refresh) => {
    expect(judgePredicate(predicateTrace(refresh)).kind).toBe(`pass`)
  })

  it.each([1, 2] as const)(
    `leaves reference DISTINCT allocation count %s unresolved`,
    (count) => {
      expect(judgeReferenceDistinct(referenceDistinctTrace(count)).kind).toBe(
        `pass`,
      )
    },
  )

  it(`rejects repeated DISTINCT support for the same function`, () => {
    const trace = replaceCut(referenceDistinctTrace(1), weightedFacadeCuts[0], [
      delta({ reference: 0, count: 1 }, 2),
    ])
    expect(judgeReferenceDistinct(trace)).toMatchObject({
      kind: `violation`,
      checkpoint: weightedFacadeCuts[0],
      values: {
        actual: { reason: `repeated support for one DISTINCT selected value` },
      },
    })
  })

  it(`rejects more DISTINCT functions than positive source support`, () => {
    const trace = referenceDistinctTrace(2).map((entry) => {
      if (
        !weightedFacadeCuts.some(
          (checkpoint) => checkpoint === entry.checkpoint,
        )
      )
        return entry
      const value = entry.value as {
        deltas: Array<Delta>
        functions: Array<FunctionProbe>
      }
      const deltas =
        entry.checkpoint === weightedFacadeCuts[0]
          ? [...value.deltas, delta({ reference: 5, count: 1 }, 1)]
          : entry.checkpoint === weightedFacadeCuts[2]
            ? [...value.deltas, delta({ reference: 5, count: 1 }, -1)]
            : value.deltas
      return {
        ...entry,
        value: {
          ...value,
          deltas,
          functions: [...value.functions, { reference: 5, value: 1 }],
        },
      }
    })
    expect(judgeReferenceDistinct(trace)).toMatchObject({
      kind: `violation`,
      checkpoint: weightedFacadeCuts[0],
      values: { actual: { reason: `wrong known result multiplicity` } },
    })
  })

  it(`rejects two DISTINCT scalar meanings from one surviving input`, () => {
    const history: WeightedFacadeHistory = {
      ...weightedHistory,
      operator: `distinct`,
      kind: `scalar`,
    }
    const changes = [
      [delta(1, 1)],
      [],
      [delta(2, 1)],
      [delta(1, -1), delta(2, -1), delta(3, 1)],
      [delta(3, -1)],
      [delta(2, 1)],
      [],
      [delta(2, -1)],
      [delta(1, 1)],
    ]
    const trace: Array<Observation> = [
      ...weightedFacadeCuts.map((checkpoint, index) =>
        cut(checkpoint, changes[index]!),
      ),
      {
        checkpoint: `changed weighted facade`,
        value: { same: true, valid: true, ready: true, count: 2 },
      },
      { checkpoint: `reach`, value: weightedFacadeState(history) },
    ]
    expect(
      checkWeightedFacade(history, trace, weightedFacadeModel(history)),
    ).toMatchObject({
      kind: `violation`,
      checkpoint: weightedFacadeCuts[2],
      values: { actual: { reason: `wrong known result multiplicity` } },
    })
  })

  it(`rejects retirement of an uninserted function`, () => {
    const trace = replaceCut(groupedTrace(false), groupedProjectionCuts[1], [
      delta(groupValue(1), -1),
      delta(groupValue(2), 1),
    ]).map((entry) =>
      entry.checkpoint === groupedProjectionCuts[1]
        ? {
            ...entry,
            value: {
              ...(entry.value as object),
              functions: [0, 1, 2].map((reference) => ({
                reference,
                value: 0,
              })),
            },
          }
        : entry,
    )
    expect(
      checkGroupedProjection(
        groupedHistory,
        trace,
        groupedProjectionModel(groupedHistory).slice(0, 2),
      ),
    ).toMatchObject({
      kind: `violation`,
      checkpoint: groupedProjectionCuts[1],
      values: { actual: { reason: `unmatched exact retirement` } },
    })
  })

  it(`rejects a weighted negative with a newly read meaning`, () => {
    const trace = replaceCut(weightedTrace(false), weightedFacadeCuts[2], [
      delta({ count: 2 }, -1),
    ])
    expect(judgeWeighted(trace)).toMatchObject({
      kind: `violation`,
      checkpoint: weightedFacadeCuts[2],
      values: { actual: { reason: `unmatched exact retirement` } },
    })
  })

  it(`rejects a negative for an initially rejected predicate`, () => {
    const trace = replaceCut(predicateTrace(false), predicateIntervalCuts[2], [
      delta(1, -1),
    ])
    expect(judgePredicate(trace)).toMatchObject({
      kind: `violation`,
      checkpoint: predicateIntervalCuts[2],
      values: { actual: { reason: `unmatched exact retirement` } },
    })
  })

  it(`rejects a balanced refresh with an impossible group meaning`, () => {
    const trace = replaceCut(groupedTrace(true), groupedProjectionCuts[1], [
      delta(groupValue(0), -1),
      delta(groupValue(1, 9), 1),
    ]).map((entry) =>
      entry.checkpoint === groupedProjectionCuts[1]
        ? {
            ...entry,
            value: {
              ...(entry.value as object),
              functions: [
                { reference: 0, value: 0 },
                { reference: 1, value: 9 },
              ],
            },
          }
        : entry,
    )
    expect(
      checkGroupedProjection(
        groupedHistory,
        trace,
        groupedProjectionModel(groupedHistory).slice(0, 2),
      ),
    ).toMatchObject({
      kind: `violation`,
      checkpoint: groupedProjectionCuts[1],
      values: { actual: { reason: `wrong current selected meaning` } },
    })
  })

  it(`rejects lost plain weighted multiplicity`, () => {
    const trace = replaceCut(weightedTrace(false), weightedFacadeCuts[2], [
      delta({ count: 1 }, -2),
    ])
    expect(judgeWeighted(trace)).toMatchObject({
      kind: `violation`,
      checkpoint: weightedFacadeCuts[2],
      values: { actual: { reason: `wrong known result multiplicity` } },
    })
  })

  it(`rejects support remaining after full group retirement`, () => {
    const trace = replaceCut(groupedTrace(false), groupedProjectionCuts[2], [])
    expect(judgeGrouped(trace)).toMatchObject({
      kind: `violation`,
      checkpoint: groupedProjectionCuts[2],
      values: { actual: { reason: `wrong known result multiplicity` } },
    })
  })

  it(`rejects support remaining after full weighted retirement`, () => {
    const trace = replaceCut(weightedTrace(false), weightedFacadeCuts[4], [])
    expect(judgeWeighted(trace)).toMatchObject({
      kind: `violation`,
      checkpoint: weightedFacadeCuts[4],
      values: { actual: { reason: `wrong known result multiplicity` } },
    })
  })

  it(`rejects support remaining after full predicate retirement`, () => {
    const trace = replaceCut(predicateTrace(true), predicateIntervalCuts[3], [])
    expect(judgePredicate(trace)).toMatchObject({
      kind: `violation`,
      checkpoint: predicateIntervalCuts[3],
      values: { actual: { reason: `wrong known result multiplicity` } },
    })
  })

  it(`rejects stale weighted values at fresh entry`, () => {
    const trace = replaceCut(weightedTrace(false), weightedFacadeCuts[5], [
      delta({ count: 1 }, 2),
    ])
    expect(judgeWeighted(trace)).toMatchObject({
      kind: `violation`,
      checkpoint: weightedFacadeCuts[5],
      values: { actual: { reason: `wrong current selected meaning` } },
    })
  })

  it(`rejects stale predicate decisions at fresh entry`, () => {
    const trace = replaceCut(
      predicateTrace(false),
      predicateIntervalCuts[4],
      [],
    )
    expect(judgePredicate(trace)).toMatchObject({
      kind: `violation`,
      checkpoint: predicateIntervalCuts[4],
      values: { actual: { reason: `wrong known result multiplicity` } },
    })
  })

  it(`rejects a child-only output dependency`, () => {
    const trace = replaceCut(weightedTrace(false), weightedFacadeCuts[1], [
      delta({ count: 1 }, -2),
      delta({ count: 2 }, 2),
    ])
    expect(judgeWeighted(trace)).toMatchObject({
      kind: `violation`,
      checkpoint: weightedFacadeCuts[1],
      values: { actual: { reason: `wrong current selected meaning` } },
    })
  })

  it(`rejects same-meaning child-only function refresh at its own guard`, () => {
    const history: WeightedFacadeHistory = {
      ...weightedHistory,
      operator: `distinct`,
      kind: `reference`,
    }
    const trace = referenceDistinctTrace(1).map((entry) =>
      entry.checkpoint === weightedFacadeCuts[1]
        ? {
            ...entry,
            value: {
              error: null,
              deltas: [
                delta({ reference: 0, count: 1 }, -1),
                delta({ reference: 5, count: 1 }, 1),
              ],
              functions: [
                { reference: 0, value: 1 },
                { reference: 5, value: 1 },
              ],
            },
          }
        : entry,
    )
    const model = weightedFacadeModel(history)
    expect(
      checkWeightedFacade(history, trace, {
        ...model,
        rules: model.rules.slice(0, 2),
      }),
    ).toMatchObject({
      kind: `violation`,
      checkpoint: weightedFacadeCuts[1],
      values: { actual: { reason: `hidden child-only dependency` } },
    })
  })

  it(`rechecks a retired immutable fixture function`, () => {
    const trace = groupedTrace(true).map((entry) =>
      entry.checkpoint === groupedProjectionCuts[2]
        ? {
            ...entry,
            value: {
              ...(entry.value as object),
              functions: [
                { reference: 0, value: 9 },
                { reference: 1, value: 0 },
              ],
            },
          }
        : entry,
    )
    expect(judgeGrouped(trace)).toMatchObject({
      kind: `violation`,
      checkpoint: groupedProjectionCuts[2],
      values: {
        actual: {
          reason: `prior function snapshot changed or was not observed`,
        },
      },
    })
  })

  it(`rechecks an immutable function that canceled in one cut`, () => {
    const trace = groupedTrace(false).map((entry) => {
      if (entry.checkpoint === groupedProjectionCuts[0])
        return {
          ...entry,
          value: {
            error: null,
            deltas: [
              delta(groupValue(4), 1),
              delta(groupValue(4), -1),
              delta(groupValue(0), 1),
            ],
            functions: [
              { reference: 4, value: 9 },
              { reference: 0, value: 0 },
            ],
          },
        }
      return entry
    })
    expect(judgeGrouped(trace)).toMatchObject({
      kind: `violation`,
      checkpoint: groupedProjectionCuts[0],
      values: {
        actual: {
          reason: `prior function snapshot changed or was not observed`,
        },
      },
    })
  })

  it(`requires the source premise and receiving state`, () => {
    const missingSource = weightedTrace(false).filter(
      ({ checkpoint }) => checkpoint !== `changed weighted facade`,
    )
    const missingReach = weightedTrace(false).filter(
      ({ checkpoint }) => checkpoint !== `reach`,
    )
    expect(judgeWeighted(missingSource).kind).not.toBe(`pass`)
    expect(judgeWeighted(missingReach).kind).not.toBe(`pass`)
  })
})
