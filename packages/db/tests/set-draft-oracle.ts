import fc from 'fast-check'
import { SetDraft } from '../src/utils/set-draft.js'
import type { MutableSet } from '../src/utils/set-draft.js'
import type { Observation, Verdict } from './oracle-config.js'

/**
 * MutableSet substitutes for the declared native Set surface: SameValueZero
 * membership, unique insertion order, size and delete's success result. A
 * SetDraft stages that surface over a retained set until install. Nested
 * installation changes its immediate parent; the outer retained set remains
 * unchanged until its own installation. These are internal substitution laws,
 * independent of index key sorting or representative choice.
 *
 * The reference below uses native Sets and full copies. Production uses sparse
 * edits. Every action reads every retained level and both iterator surfaces;
 * no private field or representation marker is part of the observation.
 */
type Value = string | number
type Action =
  | { type: 'add'; value: Value }
  | { type: 'delete'; value: Value }
  | { type: 'fork' }
  | { type: 'install' }
  | { type: 'clear' }
export type SetDraftHistory = { initial: Array<Value>; tail: Array<Action> }
const valueArbitrary = fc.oneof(
  fc.integer({ min: -3, max: 3 }),
  fc.constantFrom(NaN, -0, 0),
  fc.constantFrom('key-0', 'key-1', 'key-2', 'key-3'),
)
const actionArbitrary: fc.Arbitrary<Action> = fc.oneof(
  fc.record({
    type: fc.constantFrom('add' as const, 'delete' as const),
    value: valueArbitrary,
  }),
  fc.record({
    type: fc.constantFrom(
      'fork' as const,
      'install' as const,
      'clear' as const,
    ),
  }),
)
export const setDraftArbitrary = fc.record({
  initial: fc.array(valueArbitrary, { maxLength: 10 }),
  tail: fc.array(actionArbitrary, { maxLength: 40 }),
})
export const setDraftStates = [
  'absent membership deletion',
  'cleared edited receiver',
  'nested draft installation',
  'reinsertion moves a member to the end',
  'SameValueZero numeric and string owners',
] as const
export const setDraftLaw =
  'A staged MutableSet refines native Set membership, insertion order and deletion results while retaining every ancestor until installation.'

// This process grammar constructs legal nesting without consulting production.
// A root installation request starts a draft; a fourth nested fork installs
// one level instead. The fixed prefix supplies each named distinction while
// arbitrary tails vary cancellations, clears, values and installation timing.
function actions(history: SetDraftHistory): Array<Action> {
  const prefix: Array<Action> = [
    { type: 'fork' },
    { type: 'add', value: 'first' },
    { type: 'delete', value: 'absent' },
    { type: 'clear' },
    { type: 'add', value: 'first' },
    { type: 'add', value: 'second' },
    { type: 'delete', value: 'first' },
    { type: 'add', value: 'first' },
    { type: 'fork' },
    { type: 'add', value: NaN },
    { type: 'add', value: -0 },
    { type: 'add', value: 0 },
    { type: 'add', value: '0' },
    { type: 'install' },
    { type: 'install' },
  ]
  const result: Array<Action> = []
  let depth = 0
  for (let action of [...prefix, ...history.tail]) {
    if (action.type === 'install' && depth === 0) action = { type: 'fork' }
    else if (action.type === 'fork' && depth === 3) action = { type: 'install' }
    if (action.type === 'fork') depth++
    if (action.type === 'install') depth--
    result.push(action)
  }
  while (depth-- > 0) result.push({ type: 'install' })
  return result
}

// Wire labels preserve NaN and distinguish numeric 0 from string "0" in both
// Node and Chromium observations. Native Set canonicalizes either signed zero.
function label(value: Value): string {
  return typeof value === 'string'
    ? `string:${value}`
    : `number:${String(value)}`
}
function snapshot(set: MutableSet<Value>, probes: ReadonlyArray<Value>) {
  return {
    size: set.size,
    iterator: [...set].map(label),
    keys: [...set.keys()].map(label),
    membership: probes.map((value) => [label(value), set.has(value)]),
  }
}
function input(history: SetDraftHistory) {
  const sequence = actions(history)
  return {
    sequence,
    probes: [
      ...history.initial,
      NaN,
      -0,
      0,
      '0',
      'first',
      'second',
      'absent',
      ...sequence.flatMap((action) =>
        'value' in action ? [action.value] : [],
      ),
    ],
  }
}
export function modelSetDraft(history: SetDraftHistory): Array<Observation> {
  const { sequence, probes } = input(history)
  const levels = [new Set(history.initial)]
  return sequence.map((action, step) => {
    const current = levels.at(-1)!
    let result: boolean | undefined
    if (action.type === 'fork') levels.push(new Set(current))
    else if (action.type === 'install') {
      const parent = levels[levels.length - 2]!
      parent.clear()
      for (const value of current) parent.add(value)
      levels.pop()
      result = true
    } else if (action.type === 'clear') current.clear()
    else if (action.type === 'add') current.add(action.value)
    else result = current.delete(action.value)
    return {
      checkpoint: `set action ${step}:${action.type}`,
      value: { result, levels: levels.map((set) => snapshot(set, probes)) },
    }
  })
}
export function driveSetDraft(
  history: SetDraftHistory,
  observe: (checkpoint: string, value: unknown) => void,
): void {
  const { sequence, probes } = input(history)
  const levels: Array<MutableSet<Value>> = [new Set(history.initial)]
  for (const [step, action] of sequence.entries()) {
    try {
      const current = levels.at(-1)!
      let result: boolean | undefined
      if (action.type === 'fork') levels.push(new SetDraft(current))
      else if (action.type === 'install') {
        result =
          (current as SetDraft<Value>).install() === levels[levels.length - 2]
        levels.pop()
      } else if (action.type === 'clear') current.clear()
      else if (action.type === 'add') current.add(action.value)
      else result = current.delete(action.value)
      observe(`set action ${step}:${action.type}`, {
        result,
        levels: levels.map((set) => snapshot(set, probes)),
      })
    } catch (error) {
      observe(`set action ${step}:${action.type}`, {
        threw: error instanceof Error ? error.message : String(error),
      })
      return
    }
  }
}
export function reachedSetDraft(
  _history: SetDraftHistory,
  trace: ReadonlyArray<Observation>,
): Array<string> {
  return trace.length >= 15 &&
    !trace.some(({ value }) => 'threw' in (value as object))
    ? [...setDraftStates]
    : []
}
export function checkSetDraft(
  _history: SetDraftHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReadonlyArray<Observation>,
): Verdict {
  const mismatch = expected.findIndex(
    (entry, at) => JSON.stringify(entry) !== JSON.stringify(trace[at]),
  )
  return mismatch < 0 && trace.length === expected.length
    ? { kind: 'pass' }
    : {
        kind: 'violation',
        law: setDraftLaw,
        checkpoint: expected[Math.max(0, mismatch)]!.checkpoint,
        difference:
          'staged membership, insertion order, delete result or retained ancestor differs from native Set',
        values: { actual: trace[mismatch], expected: expected[mismatch] },
      }
}
