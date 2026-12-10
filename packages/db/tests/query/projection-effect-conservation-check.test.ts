import { expect, it } from 'vitest'
import {
  checkEffectPredicate,
  checkEffectWeighted,
} from './includes-effect-conservation-check-oracle.js'
import { createEffectKeyObservation } from './effect-conservation-key-observation.js'
import {
  predicateIntervalCuts,
  predicateIntervalModel,
  predicateIntervalState,
  weightedFacadeCuts,
  weightedFacadeModel,
  weightedFacadeState,
} from './includes-projection-conservation-check-oracle.js'
import type { EffectWeightedHistory } from './includes-effect-conservation-check-oracle.js'
import type { PredicateIntervalHistory } from './includes-projection-conservation-check-oracle.js'
import type { Observation } from '../oracle-config.js'

// Ordinary shared-check controls. These authored callback observations neither
// invoke production nor supply receiving/reach credit. Native calibrations bind
// to the actual Effect histories in includes-effect-conservation-oracle.ts.
type Value = { count: number }
type Event = {
  type: `enter` | `exit` | `update`
  key: number
  value: Value
  previousValue?: Value
}
const history: EffectWeightedHistory = {
  operator: `plain`,
  kind: `record`,
  readsFacade: true,
  having: false,
  initial: 1,
  added: 1,
  removed: 1,
  support: 2,
}
function weightedTrace(kind: `record` | `reference`): Array<Observation> {
  const first = { count: 1 },
    peer = { count: 1 },
    replacement = { count: 3 }
  const restored = { count: 2 },
    restoredPeer = { count: 2 }
  const last = { count: 1 },
    lastPeer = { count: 1 }
  const events: Array<Array<Event>> = [
    [
      { type: `enter`, key: 1, value: first },
      { type: `enter`, key: 2, value: peer },
    ],
    [],
    [{ type: `exit`, key: 2, value: peer }],
    [{ type: `update`, key: 1, previousValue: first, value: replacement }],
    [{ type: `exit`, key: 1, value: replacement }],
    [
      { type: `enter`, key: 1, value: restored },
      { type: `enter`, key: 2, value: restoredPeer },
    ],
    [],
    [
      { type: `exit`, key: 1, value: restored },
      { type: `exit`, key: 2, value: restoredPeer },
    ],
    [
      { type: `enter`, key: 1, value: last },
      { type: `enter`, key: 2, value: lastPeer },
    ],
  ]
  return [
    ...([`batch`, `named`] as const).flatMap((channel) => {
      const names = new Map<Value, number>()
      const capture = (value: Value) => {
        if (!names.has(value)) names.set(value, names.size)
        return kind === `reference`
          ? { reference: names.get(value)!, count: value.count }
          : { count: value.count }
      }
      return weightedFacadeCuts.map((checkpoint, index) => {
        const deltas: Array<{ value: unknown; weight: number }> = []
        const captured = events[index]!.map((event) => {
          const previousValue =
            event.type === `update` ? capture(event.previousValue!) : undefined
          const value = capture(event.value)
          if (event.type === `update`)
            deltas.push({ value: previousValue, weight: -1 })
          deltas.push({ value, weight: event.type === `exit` ? -1 : 1 })
          return {
            ...event,
            value,
            ...(event.type === `update` ? { previousValue } : {}),
          }
        })
        return {
          checkpoint: `${channel}/${checkpoint}`,
          value: {
            error: null,
            disposed: false,
            events: captured,
            deltas,
            functions:
              kind === `reference`
                ? [...names].map(([value, reference]) => ({
                    reference,
                    value: value.count,
                  }))
                : [],
            retained:
              kind === `record`
                ? [...names].map(([value, reference]) => ({
                    reference,
                    initial: { count: value.count },
                    current: { count: value.count },
                  }))
                : [],
          },
        }
      })
    }),
    {
      checkpoint: `changed weighted facade`,
      value: { same: true, valid: true, ready: true, count: 2 },
    },
    { checkpoint: `effect callback path`, value: true },
    {
      checkpoint: `reach`,
      value: `effect/${weightedFacadeState({ ...history, kind })}`,
    },
  ]
}
const judge = (
  trace: ReadonlyArray<Observation>,
  kind: `record` | `reference` = `record`,
) =>
  checkEffectWeighted(
    { ...history, kind },
    trace,
    weightedFacadeModel({ ...history, kind }),
  )

it.each([`record`, `reference`] as const)(
  `accepts both Effect channels for %s outputs`,
  (kind) => {
    expect(judge(weightedTrace(kind), kind).kind).toBe(`pass`)
  },
)

it(`rejects the wrong previousValue even when signed deltas are clean`, () => {
  const trace = weightedTrace(`record`).map((entry) => {
    if (entry.checkpoint !== `batch/same-key replacement`) return entry
    const value = entry.value as { events: Array<Event> }
    return {
      ...entry,
      value: {
        ...value,
        events: value.events.map((event) => ({
          ...event,
          previousValue: { count: 9 },
        })),
      },
    }
  })
  expect(judge(trace)).toMatchObject({
    kind: `violation`,
    checkpoint: `batch/same-key replacement`,
    difference: `Effect did not retire the prior delivered value.`,
  })
})

it(`rejects mutation of a previously delivered record`, () => {
  const trace = weightedTrace(`record`).map((entry) => {
    if (entry.checkpoint !== `named/child growth`) return entry
    const value = entry.value as {
      retained: Array<{ reference: number; initial: Value; current: Value }>
    }
    return {
      ...entry,
      value: {
        ...value,
        retained: value.retained.map((record, index) =>
          index === 0 ? { ...record, current: { count: 9 } } : record,
        ),
      },
    }
  })
  expect(judge(trace)).toMatchObject({
    kind: `violation`,
    checkpoint: `named/child growth`,
    difference: `A previously delivered fixture record changed.`,
  })
})

it(`rejects mutation of a previously delivered function result`, () => {
  const trace = weightedTrace(`reference`).map((entry) => {
    if (entry.checkpoint !== `named/child growth`) return entry
    const value = entry.value as {
      functions: Array<{ reference: number; value: number }>
    }
    return {
      ...entry,
      value: {
        ...value,
        functions: value.functions.map((record, index) =>
          index === 0 ? { ...record, value: 9 } : record,
        ),
      },
    }
  })
  expect(judge(trace, `reference`)).toMatchObject({
    kind: `violation`,
    checkpoint: `child growth`,
    values: {
      actual: { reason: `prior function snapshot changed or was not observed` },
    },
  })
})

it(`rejects a disposed Effect retaining its old output`, () => {
  const trace = weightedTrace(`record`).map((entry) =>
    entry.checkpoint === `batch/child growth`
      ? {
          ...entry,
          value: {
            ...(entry.value as object),
            disposed: true,
            error: `Effect source: graph failed`,
          },
        }
      : entry,
  )
  expect(judge(trace)).toMatchObject({
    kind: `violation`,
    checkpoint: `batch/child growth`,
  })
})

it(`requires both actual callback channels`, () => {
  const trace = weightedTrace(`record`).filter(
    ({ checkpoint }) => !checkpoint.startsWith(`named/`),
  )
  expect(judge(trace).kind).not.toBe(`pass`)
})

it(`rejects an initially absent predicate exit through callback continuity`, () => {
  const predicate: PredicateIntervalHistory = {
    mode: `where`,
    operator: `plain`,
    initialVisible: false,
    support: 2,
    initial: 1,
    added: 1,
  }
  const trace: Array<Observation> = [
    ...([`batch`, `named`] as const).flatMap((channel) =>
      predicateIntervalCuts.map((checkpoint) => ({
        checkpoint: `${channel}/${checkpoint}`,
        value: {
          error: null,
          disposed: false,
          events:
            checkpoint === `predicate partial retirement`
              ? [{ type: `exit`, key: 1, value: 1 }]
              : [],
          deltas: [],
          functions: [],
          retained: [],
        },
      })),
    ),
    { checkpoint: `effect callback path`, value: true },
    {
      checkpoint: `predicate changed facade`,
      value: { same: true, valid: true, ready: true, count: 2 },
    },
    {
      checkpoint: `reach`,
      value: `effect/${predicateIntervalState(predicate)}`,
    },
  ]
  expect(
    checkEffectPredicate(predicate, trace, predicateIntervalModel(predicate)),
  ).toMatchObject({
    kind: `violation`,
    checkpoint: `batch/predicate partial retirement`,
    difference: `Effect changed an absent key.`,
  })
})

it.each([null, undefined])(
  `rejects a missing Effect cut %s at the boundary`,
  (value) => {
    const trace = weightedTrace(`record`).map((entry) =>
      entry.checkpoint === `batch/child growth` ? { ...entry, value } : entry,
    )
    expect(judge(trace)).toMatchObject({
      kind: `violation`,
      checkpoint: `batch/child growth`,
      difference: `The actual Effect channel did not supply its callback observations.`,
    })
  },
)

it.each([null, undefined])(
  `rejects an empty Effect event %s at the boundary`,
  (event) => {
    const trace = weightedTrace(`record`).map((entry) =>
      entry.checkpoint === `batch/child growth`
        ? { ...entry, value: { ...(entry.value as object), events: [event] } }
        : entry,
    )
    expect(judge(trace)).toMatchObject({
      kind: `violation`,
      checkpoint: `batch/child growth`,
      difference: `Effect delivered a malformed public event.`,
    })
  },
)

// Observer-only controls. The synthetic selected-value history supplies no
// production receiving credit. These controls retain the same shared judgment
// while varying only opaque native key spelling or one invalid callback.
function observeEventKeys(
  trace: ReadonlyArray<Observation>,
  observeKey: (key: unknown) => unknown,
): Array<Observation> {
  return trace.map((entry) => {
    if (
      !entry.checkpoint.startsWith(`batch/`) &&
      !entry.checkpoint.startsWith(`named/`)
    )
      return entry
    const value = entry.value as { events: Array<{ key: unknown }> }
    return {
      ...entry,
      value: {
        ...value,
        events: value.events.map((event) => ({
          ...event,
          key: observeKey(event.key),
        })),
      },
    }
  })
}
function opaqueTrace(trace: ReadonlyArray<Observation>) {
  return observeEventKeys(trace, createEffectKeyObservation(true))
}
function changeEventKey(
  trace: ReadonlyArray<Observation>,
  checkpoint: string,
  replacement: unknown,
) {
  return trace.map((entry) => {
    if (entry.checkpoint !== checkpoint) return entry
    const value = entry.value as { events: Array<{ key: unknown }> }
    return {
      ...entry,
      value: {
        ...value,
        events: value.events.map((event) => ({ ...event, key: replacement })),
      },
    }
  })
}
function judgePrefix(trace: ReadonlyArray<Observation>, length: number) {
  const cuts = new Set<string>(weightedFacadeCuts.slice(0, length))
  const prefix = trace.filter(
    ({ checkpoint }) =>
      (!checkpoint.startsWith(`batch/`) && !checkpoint.startsWith(`named/`)) ||
      cuts.has(checkpoint.slice(checkpoint.indexOf(`/`) + 1)),
  )
  const model = weightedFacadeModel(history)
  return checkEffectWeighted(history, prefix, {
    ...model,
    rules: model.rules.slice(0, length),
  })
}

it(`observes equivalent opaque key spellings with one shared bijection`, () => {
  const first = opaqueTrace(
    observeEventKeys(weightedTrace(`reference`), (key) =>
      key === 1 ? 3307309605 : `runtime-group-A`,
    ),
  )
  const second = opaqueTrace(
    observeEventKeys(weightedTrace(`reference`), (key) =>
      key === 1 ? 593628394 : `runtime-group-B`,
    ),
  )
  expect(first).toEqual(second)
  expect(judge(first, `reference`).kind).toBe(`pass`)
  expect(judge(second, `reference`).kind).toBe(`pass`)
})

it(`keeps authored key values and types literal`, () => {
  const observeKey = createEffectKeyObservation(false)
  for (const key of [1, `1`, `runtimeReference`, `opaque-effect-key:0`])
    expect(observeKey(key)).toBe(key)
  expect(observeEventKeys(weightedTrace(`record`), observeKey)).toEqual(
    weightedTrace(`record`),
  )
})

it(`keeps distinct native keys distinct and repeated keys stable`, () => {
  const observeKey = createEffectKeyObservation(true)
  const number = observeKey(1)
  const string = observeKey(`1`)
  const labelAsNative = observeKey(number)
  expect(new Set([number, string, labelAsNative]).size).toBe(3)
  expect(observeKey(1)).toBe(number)
  expect(observeKey(`1`)).toBe(string)
  expect(observeKey(number)).toBe(labelAsNative)
})

it(`rejects a missed update after opaque key observation`, () => {
  const trace = weightedTrace(`record`).map((entry) =>
    entry.checkpoint === `batch/same-key replacement`
      ? {
          ...entry,
          value: { ...(entry.value as object), events: [], deltas: [] },
        }
      : entry,
  )
  expect(judgePrefix(opaqueTrace(trace), 4)).toMatchObject({
    kind: `violation`,
    checkpoint: `same-key replacement`,
    values: { actual: { reason: `wrong current selected meaning` } },
  })
})

it(`rejects a missed exit after opaque key observation`, () => {
  const trace = weightedTrace(`record`).map((entry) =>
    entry.checkpoint === `batch/full support retirement`
      ? {
          ...entry,
          value: { ...(entry.value as object), events: [], deltas: [] },
        }
      : entry,
  )
  expect(judgePrefix(opaqueTrace(trace), 5)).toMatchObject({
    kind: `violation`,
    checkpoint: `full support retirement`,
    values: { actual: { reason: `wrong known result multiplicity` } },
  })
})

it(`rejects an update for the wrong opaque key`, () => {
  const trace = opaqueTrace(
    changeEventKey(weightedTrace(`record`), `batch/same-key replacement`, 97),
  )
  expect(judge(trace)).toMatchObject({
    kind: `violation`,
    checkpoint: `batch/same-key replacement`,
    difference: `Effect changed an absent key.`,
  })
})

it(`rejects an exit attributed to another active opaque key`, () => {
  const trace = opaqueTrace(
    changeEventKey(
      weightedTrace(`reference`),
      `batch/partial support retirement`,
      1,
    ),
  )
  expect(judge(trace, `reference`)).toMatchObject({
    kind: `violation`,
    checkpoint: `batch/partial support retirement`,
    difference: `Effect did not retire the prior delivered value.`,
  })
})

it(`preserves a native collision for the shared key check to reject`, () => {
  const trace = opaqueTrace(
    changeEventKey(weightedTrace(`reference`), `batch/initial`, 7),
  )
  expect(judge(trace, `reference`)).toMatchObject({
    kind: `violation`,
    checkpoint: `batch/initial`,
    difference: `Effect entered an already active key.`,
  })
})

it(`does not turn a malformed opaque key into a valid key`, () => {
  const trace = opaqueTrace(
    changeEventKey(weightedTrace(`record`), `batch/initial`, null),
  )
  expect(judge(trace)).toMatchObject({
    kind: `violation`,
    checkpoint: `batch/initial`,
    difference: `Effect delivered a malformed public event.`,
  })
})
