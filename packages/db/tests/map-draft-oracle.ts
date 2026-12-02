import fc from 'fast-check'
import { MapDraft } from '../src/utils/map-draft.js'
import type { MutableMap } from '../src/utils/map-draft.js'
import type { Observation, Verdict } from './oracle-config.js'

/**
 * MutableMap substitutes for its declared native Map surface. MapDraft stages
 * those operations over an installed map, and explicitly preserves insertion
 * order. Deleting an absent key returns false without changing size; an
 * overwrite retains its position, while delete followed by set appends it.
 * Installation makes the staged ordered mapping visible in its source.
 *
 * Why read both sides of installation? A cleared draft can leak retained rows
 * only before install; a reinserted key can lose its new position only after
 * install. Native Maps and full copies predict both cuts independently of
 * sparse edits. Each active-draft action compares values, presence, strict deletion results,
 * size and raw ordered entries/keys while the source stays unchanged. Active
 * draft observations end at installation; only the immediate source is read
 * afterward. Further actions start a fresh draft, never read the retired one.
 *
 * This component judgment is separate from index sorting and preparation work.
 * It covers bounded scalar keys/values, including NaN, signed zero and present
 * undefined. Nested drafts, mutation during iteration, editable/adopt callbacks,
 * retained installed draft handles and external source writes are not exercised.
 */
type Key = string | number
type Value = string | number | undefined
type Action =
  | { type: 'set'; key: Key; value: Value }
  | { type: 'delete'; key: Key }
  | { type: 'clear' | 'install' }
export type MapDraftHistory = {
  initial: Array<[Key, Value]>
  actions: Array<Action>
}

const keyArbitrary = fc.oneof(
  fc.integer({ min: 0, max: 7 }),
  fc.constantFrom(NaN, -0, 0),
  fc.constantFrom('first', 'second', 'absent', 'missing', '0', '__proto__'),
)
const valueArbitrary = fc.oneof(keyArbitrary, fc.constant(undefined))
const actionArbitrary: fc.Arbitrary<Action> = fc.oneof(
  fc.record({
    type: fc.constant('set' as const),
    key: keyArbitrary,
    value: valueArbitrary,
  }),
  fc.record({ type: fc.constant('delete' as const), key: keyArbitrary }),
  fc.record({ type: fc.constantFrom('clear' as const, 'install' as const) }),
)
export const mapDraftArbitrary: fc.Arbitrary<MapDraftHistory> = fc.record({
  initial: fc.array(fc.tuple(keyArbitrary, valueArbitrary), { maxLength: 8 }),
  actions: fc.array(actionArbitrary, { maxLength: 40 }),
})
export const mapDraftLaw =
  'A staged MutableMap refines native Map values, presence, size, ordered iteration and deletion results, retaining its source until installation.'

// Constructors splice legal prefixes into the same arbitrary. Keys and values
// come from generated bases; peers are distinct in the declared key domain.
// The untouched tail varies later clears, reuse and installation boundaries.
// Removing absent origins loses distinct admission paths. Removing overwrite,
// clear or reinsertion loses respectively duplicate, stale-row or installed-order
// sensitivity. Duplicate initial keys are resolved by native Map construction.
function construct(
  base: MapDraftHistory,
  prefix: (key: Key, peer: Key, absent: Key, value: Value) => Array<Action>,
  undefinedValue = false,
): MapDraftHistory {
  const key = base.initial[0]?.[0] ?? 'first'
  const peer = key === 'first' ? 'second' : 'first'
  const absent = key === 'absent' ? 'missing' : 'absent'
  const value = base.initial[0]?.[1]
  const actions = prefix(key, peer, absent, value)
  return {
    initial: [
      [key, undefinedValue ? undefined : value],
      [peer, base.initial[1]?.[1]],
    ],
    actions: [...actions, ...base.actions.slice(0, 40 - actions.length)],
  }
}
export const mapDraftConstructions = [
  {
    name: 'absent deletion before edits',
    build: (base: MapDraftHistory) =>
      construct(base, (_key, _peer, absent) => [
        { type: 'delete', key: absent },
      ]),
  },
  {
    name: 'absent deletion after deletion',
    build: (base: MapDraftHistory) =>
      construct(base, (key) => [
        { type: 'delete', key },
        { type: 'delete', key },
      ]),
  },
  {
    name: 'absent deletion after insertion and deletion',
    build: (base: MapDraftHistory) =>
      construct(base, (_key, _peer, absent, value) => [
        { type: 'set', key: absent, value },
        { type: 'delete', key: absent },
        { type: 'delete', key: absent },
      ]),
  },
  {
    name: 'absent deletion after clear',
    build: (base: MapDraftHistory) =>
      construct(base, (key) => [{ type: 'clear' }, { type: 'delete', key }]),
  },
  {
    name: 'deletion of present undefined',
    build: (base: MapDraftHistory) =>
      construct(base, (key) => [{ type: 'delete', key }], true),
  },
  {
    name: 'overwrite of an installed key',
    build: (base: MapDraftHistory) =>
      construct(base, (key, _peer, _absent, value) => [
        { type: 'set', key, value },
      ]),
  },
  {
    name: 'clear over populated retained source',
    build: (base: MapDraftHistory) =>
      construct(base, () => [{ type: 'clear' }]),
  },
  {
    name: 'installation after source key reinsertion',
    build: (base: MapDraftHistory) =>
      construct(base, (key, _peer, _absent, value) => [
        { type: 'delete', key },
        { type: 'set', key, value },
        { type: 'install' },
      ]),
  },
]

// Labels preserve undefined versus absence, numeric versus string keys, NaN
// and signed-zero values in portable observations. Native Map canonicalizes
// signed-zero keys. No ordering or multiplicity is normalized away.
function label(value: Key | Value | boolean): string {
  if (typeof value === 'number' && Object.is(value, -0)) return 'number:-0'
  return `${typeof value}:${String(value)}`
}
function keyLabel(key: Key): string {
  return label(typeof key === 'number' && key === 0 ? 0 : key)
}
function snapshot(map: MutableMap<Key, Value>, probes: ReadonlyArray<Key>) {
  return {
    size: map.size,
    entries: [...map.entries()].map(([key, value]) => [
      keyLabel(key),
      label(value),
    ]),
    keys: [...map.keys()].map(keyLabel),
    lookups: probes.map((key) => ({
      key: keyLabel(key),
      has: map.has(key),
      value: label(map.get(key)),
    })),
  }
}
export type MapDraftCut = {
  result: string
  source: ReturnType<typeof snapshot>
  draft?: ReturnType<typeof snapshot>
}
function input(history: MapDraftHistory) {
  return {
    actions: [...history.actions, { type: 'install' as const }],
    probes: [
      ...history.initial.map(([key]) => key),
      ...history.actions.flatMap((action) =>
        'key' in action ? [action.key] : [],
      ),
      NaN,
      0,
      '0',
    ],
  }
}
function checkpoint(step: number, action: Action): string {
  return `map action ${step}:${action.type}`
}

// Native Map is the independent whole-state reference for the declared surface.
// The retained/private pair is necessary: equal private maps can have different
// still-installed sources, observable until their next installation.
export function modelMapDraft(history: MapDraftHistory): Array<Observation> {
  const { actions, probes } = input(history)
  let source = new Map(history.initial)
  let draft = new Map(source)
  const read = (result = label(undefined)): MapDraftCut => ({
    result,
    source: snapshot(source, probes),
    draft: snapshot(draft, probes),
  })
  const trace: Array<Observation> = [
    { checkpoint: 'map draft starts', value: read() },
  ]
  for (const [step, action] of actions.entries()) {
    let result: boolean | undefined
    if (action.type === 'set') draft.set(action.key, action.value)
    else if (action.type === 'delete') result = draft.delete(action.key)
    else if (action.type === 'clear') draft.clear()
    else source = new Map(draft)
    trace.push({
      checkpoint: checkpoint(step, action),
      value:
        action.type === 'install'
          ? { result: label(result), source: snapshot(source, probes) }
          : read(label(result)),
    })
    if (action.type === 'install') draft = new Map(source)
  }
  return trace
}

// The real helper drives each action. Installation is observed on its immediate
// source before creating another draft. Scalar snapshots copy synchronously;
// there are no timers, subscriptions or cleanup that can erase these cuts.
export function driveMapDraft(
  history: MapDraftHistory,
  observe: (checkpoint: string, value: unknown) => void,
): void {
  const { actions, probes } = input(history)
  const source = new Map(history.initial)
  let draft = new MapDraft<Key, Value>(source)
  const read = (result = label(undefined)): MapDraftCut => ({
    result,
    source: snapshot(source, probes),
    draft: snapshot(draft, probes),
  })
  observe('map draft starts', read())
  for (const [step, action] of actions.entries()) {
    let result: boolean | undefined
    if (action.type === 'set') draft.set(action.key, action.value)
    else if (action.type === 'delete') result = draft.delete(action.key)
    else if (action.type === 'clear') draft.clear()
    else draft.install()
    observe(
      checkpoint(step, action),
      action.type === 'install'
        ? { result: label(result), source: snapshot(source, probes) }
        : read(label(result)),
    )
    if (action.type === 'install') draft = new MapDraft(source)
  }
}

// Reach examines the executed action's actual preceding snapshots. It records
// premises, not whether the subsequent result obeyed the law. For example,
// stale cleared entries do not erase the fact that clear ran over retained rows.
export function reachedMapDraft(
  history: MapDraftHistory,
  trace: ReadonlyArray<Observation>,
): Array<string> {
  const states = new Set<string>()
  const actions = input(history).actions
  const cut = (step: number) =>
    trace.find(
      (entry) =>
        entry.checkpoint ===
        (step < 0 ? 'map draft starts' : checkpoint(step, actions[step]!)),
    )?.value as MapDraftCut | undefined
  const lookup = (value: MapDraftCut | undefined, key: Key, source = false) =>
    (source ? value?.source : (value?.draft ?? value?.source))?.lookups.find(
      (entry) => entry.key === keyLabel(key),
    )
  for (const [step, action] of actions.entries()) {
    const before = cut(step - 1)
    if (!before?.source || !cut(step)) continue
    const previous = actions[step - 1]
    if (action.type === 'delete') {
      const prior = lookup(before, action.key)
      if (prior?.has && prior.value === label(undefined))
        states.add('deletion of present undefined')
      if (prior?.has === false) {
        if (step === 0) states.add('absent deletion before edits')
        if (previous?.type === 'clear' && lookup(before, action.key, true)?.has)
          states.add('absent deletion after clear')
        if (
          previous?.type === 'delete' &&
          keyLabel(previous.key) === keyLabel(action.key) &&
          lookup(cut(step - 2), action.key)?.has
        ) {
          states.add('absent deletion after deletion')
          const inserted = actions[step - 2]
          if (
            inserted?.type === 'set' &&
            keyLabel(inserted.key) === keyLabel(action.key) &&
            lookup(cut(step - 3), action.key)?.has === false
          )
            states.add('absent deletion after insertion and deletion')
        }
      }
    }
    if (
      action.type === 'set' &&
      lookup(before, action.key)?.has &&
      lookup(before, action.key, true)?.has
    )
      states.add('overwrite of an installed key')
    if (action.type === 'clear' && before.source.size > 0)
      states.add('clear over populated retained source')
    if (action.type === 'install' && previous?.type === 'set') {
      const removed = actions[step - 2]
      const key = keyLabel(previous.key)
      if (
        removed?.type === 'delete' &&
        keyLabel(removed.key) === key &&
        lookup(cut(step - 3), previous.key, true)?.has &&
        before.source.keys.at(-1) !== key &&
        (before.draft ?? before.source).keys.at(-1) === key
      )
        states.add('installation after source key reinsertion')
    }
  }
  return [...states]
}

export function checkMapDraft(
  _history: MapDraftHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReadonlyArray<Observation>,
): Verdict {
  const mismatch = expected.findIndex(
    (entry, at) => JSON.stringify(entry) !== JSON.stringify(trace[at]),
  )
  if (mismatch < 0 && trace.length === expected.length) return { kind: 'pass' }
  const at = mismatch < 0 ? expected.length : mismatch
  return {
    kind: 'violation',
    law: mapDraftLaw,
    checkpoint: expected[at]?.checkpoint ?? 'map draft finishes',
    difference:
      'staged Map result, ordered multiplicity, retained source or installed order differs from native Map',
    values: { actual: trace[at], expected: expected[at] },
  }
}
