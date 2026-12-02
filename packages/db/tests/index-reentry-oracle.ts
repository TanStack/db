import fc from 'fast-check'
import { Temporal } from 'temporal-polyfill'
import { BasicIndex } from '../src/indexes/basic-index.js'
import { BTreeIndex } from '../src/indexes/btree-index.js'
import { PropRef } from '../src/query/ir.js'
import type { BaseIndex } from '../src/indexes/base-index.js'
import type { Observation, Verdict } from './oracle-config.js'

/**
 * A direct index is one derived multimap. Independent writes from a stable
 * comparator keep their effects when add, update, remove or build returns.
 * Exact membership, key count and complete ordered reads must describe the
 * same rows. A later write at a retired value must not revive an ordered slot.
 *
 * Authority: IndexInterface and the index-update oracle's derived-multimap
 * contract; coherent publication's independent-write rule. These histories
 * use distinct string row keys and authored numeric order. Equal-time Dates,
 * signed zero, equal-content binary values and Temporal.Instants also repeat
 * same-domain equivalent updates. The comparator maps the sole opaque peer
 * class to its authored numeric position; no production normalizer computes
 * expected rows. A Date-to-number control retains the real domain transition.
 * They do not promise comparator call counts, arbitrary callbacks, same-key
 * competing writes, invalid comparators or arbitrary JavaScript value kinds.
 */
const types = ['BasicIndex', 'BTreeIndex'] as const
const operations = ['add', 'update', 'remove', 'build'] as const
const nestedWrites = [
  'add',
  'remove',
  'update',
  'keep add',
  'keep remove',
  'keep date',
  'keep zero',
  'keep binary',
  'keep temporal',
] as const
type NestedWrite =
  | (typeof nestedWrites)[number]
  | 'keep'
  | 'domain'
  | 'repeat outer add'
  | 'repeat outer remove'
export type ReentryScenario = {
  type: (typeof types)[number]
  operation: (typeof operations)[number]
  nested: NestedWrite
  name: string
}
function scenario(
  type: ReentryScenario['type'],
  operation: ReentryScenario['operation'],
  nested: NestedWrite,
): ReentryScenario {
  return {
    type,
    operation,
    nested,
    name: `${type}: ${operation} with nested ${nested}`,
  }
}
export const indexReentryCases = types.flatMap((type) => [
  ...operations.flatMap((operation) =>
    nestedWrites.map((nested) => scenario(type, operation, nested)),
  ),
  scenario(type, 'update', 'keep'),
  scenario(type, 'update', 'domain'),
  scenario(type, 'add', 'repeat outer add'),
  scenario(type, 'remove', 'repeat outer remove'),
])
export type IndexReentryHistory = {
  scenario: ReentryScenario
  width: number
  stride: number
  offset: number
  cut: 'first' | 'last' | number
  outerLast: boolean
  reverseAnchors: boolean
}
// Signed zero fixes the peer at zero, so anchor the other rows at positive
// multiples of stride. That world always has a distinct outer exact value
// and a comparison cut, including a two-row build. Offset translations cannot
// preserve the signed-zero distinction; other worlds retain their full range.
function anchorSignedZero(history: IndexReentryHistory): IndexReentryHistory {
  return history.scenario.nested === 'keep zero'
    ? { ...history, offset: history.stride }
    : history
}
export const indexReentryArbitrary = fc
  .record({
    scenario: fc.constantFrom(...indexReentryCases),
    width: fc.integer({ min: 2, max: 8 }),
    stride: fc.integer({ min: 1, max: 32 }),
    offset: fc.integer({ min: -32, max: 32 }),
    outerLast: fc.boolean(),
    reverseAnchors: fc.boolean(),
    cut: fc.oneof(
      fc.constant('first' as const),
      fc.constant('last' as const),
      fc.nat({ max: 1023 }),
    ),
  })
  .map(anchorSignedZero, (history) => history as IndexReentryHistory)
export const indexReentryStates = indexReentryCases.flatMap(({ name }) =>
  ['first', 'last'].map((cut) => `${name}: ${cut}`),
)
export const indexReentryConstructed = indexReentryCases.flatMap((entry) =>
  (['first', 'last'] as const).map((cut) => ({
    name: `${entry.name}: ${cut}`,
    enters: [`${entry.name}: ${cut}`],
    build: (history: IndexReentryHistory) =>
      anchorSignedZero({
        ...history,
        scenario: entry,
        cut,
      }),
  })),
)
export const indexReentryFixed = [
  ['BasicIndex', 'add', 'add', 0],
  ['BTreeIndex', 'add', 'add', 1],
  ['BasicIndex', 'remove', 'remove', 1],
  ['BTreeIndex', 'remove', 'add', 0],
  ['BasicIndex', 'build', 'add', 0],
  ['BTreeIndex', 'build', 'add', 1],
  ['BasicIndex', 'update', 'keep add', 0],
  ['BTreeIndex', 'update', 'keep remove', 0],
].map(([type, operation, nested, cut]) => ({
  name: `${type} ${operation} retains ${nested} at cut ${cut}`,
  history: {
    scenario: indexReentryCases.find(
      (entry) =>
        entry.type === type &&
        entry.operation === operation &&
        entry.nested === nested,
    )!,
    width: 2,
    stride: 10,
    offset: 0,
    cut: cut as number,
    outerLast: false,
    reverseAnchors: false,
  },
}))
export const indexReentryLaw =
  'Every returned index write and its finite independent comparator write refine one row Map, including order, multiplicity and later reuse of a retired value.'

function rowsFor({
  scenario: entry,
  width,
  stride,
  offset,
  outerLast,
  reverseAnchors,
}: IndexReentryHistory) {
  const anchors = Array.from(
    { length: width - 2 },
    (_, key): [string, number] => [`anchor${key}`, offset + (key + 3) * stride],
  )
  if (reverseAnchors) anchors.reverse()
  const outer: [string, number] = ['outer', offset + 2 * stride]
  return new Map([
    ['peer', entry.nested === 'keep zero' ? 0 : offset + stride],
    ...(outerLast ? [...anchors, outer] : [outer, ...anchors]),
  ])
}
function probesFor(history: IndexReentryHistory) {
  return [
    history.offset - history.stride,
    history.offset,
    ...rowsFor(history).values(),
  ]
}
// This model stores authored row ownership, not ordered buckets or positions.
// The outer and nested writes touch different keys, so their final effects
// commute. Sorting the complete row table independently gives every read.
function rowSnapshot(
  rows: ReadonlyMap<string, number>,
  probes: ReadonlyArray<number>,
) {
  const order = [...rows]
    .sort(([a, av], [b, bv]) => av - bv || a.localeCompare(b))
    .map(([key]) => key)
  return {
    count: rows.size,
    order,
    reverse: [...order].reverse(),
    exact: probes.map((value) =>
      [...rows]
        .filter(([, v]) => v === value)
        .map(([key]) => key)
        .sort(),
    ),
  }
}
export function modelIndexReentry(history: IndexReentryHistory) {
  const rows = rowsFor(history)
  if (history.scenario.operation === 'remove') rows.delete('outer')
  switch (history.scenario.nested) {
    case 'add':
      rows.set('independent', history.offset)
      break
    case 'remove':
      rows.delete('peer')
      break
    case 'update':
      rows.set('peer', history.offset - history.stride)
      break
  }
  const probes = probesFor(history)
  const after = rowSnapshot(rows, probes)
  rows.set('continuation', history.offset + 2 * history.stride)
  const repeated = history.scenario.nested.startsWith('repeat outer')
  const domains = (count: number) => ({
    count,
    numeric: true,
    date: count === 0,
  })
  return {
    after,
    continued: rowSnapshot(rows, probes),
    // The authored peer remains a Date/Binary/Temporal row in these no-op
    // histories. Normalized equality does not make its range domain numeric.
    numericRangeDomain: !['keep date', 'keep binary', 'keep temporal'].includes(
      history.scenario.nested,
    ),
    ...(repeated
      ? {
          repeatDomainReads: [
            domains(after.count),
            domains(rows.size),
            ...Array.from({ length: rows.size }, (_, position) =>
              domains(rows.size - position - 1),
            ),
            { count: 1, numeric: false, date: true },
          ],
        }
      : {}),
  }
}

/**
 * A nonreentrant run measures available comparison cuts solely to schedule
 * the callback. Its result supplies no expected membership or order. Choosing
 * first, last, or a generated ordinal modulo that count reaches a comparison
 * before any nested mutation can change the comparison schedule. The actual
 * run must enter the selected cut. Every comparison and assertion runs again
 * through the receiving browser driver with this same model and checker.
 */
export function driveIndexReentry(
  history: IndexReentryHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const { scenario: entry, offset, stride } = history
  const Index = entry.type === 'BasicIndex' ? BasicIndex : BTreeIndex
  const authored = rowsFor(history)
  const peerNumber = authored.get('peer')!
  const sameDomain = [
    'keep date',
    'keep zero',
    'keep binary',
    'keep temporal',
  ].includes(entry.nested)
  const peerValue = (updated = false): unknown => {
    if (entry.nested === 'domain' || entry.nested === 'keep date')
      return new Date(peerNumber)
    if (entry.nested === 'keep zero') return updated ? 0 : -0
    if (entry.nested === 'keep binary')
      return new Uint8Array([Math.abs(peerNumber) % 256])
    if (entry.nested === 'keep temporal')
      return Temporal.Instant.fromEpochNanoseconds(
        BigInt(peerNumber) * 1_000_000n,
      )
    return peerNumber
  }
  const peer = {
    value: peerValue(),
  }
  const item = (key: string, value: number) =>
    key === 'peer' ? peer : { value }
  const initialize = (index: BaseIndex<string>) => {
    if (entry.operation === 'build') return
    for (const [key, value] of authored) {
      if (key === 'outer' && entry.operation === 'add') continue
      index.add(
        key,
        key === 'outer' && entry.operation === 'update'
          ? { value: offset - stride }
          : item(key, value),
      )
    }
  }
  const outer = (index: BaseIndex<string>) => {
    const next = { value: offset + 2 * stride }
    if (entry.operation === 'add') index.add('outer', next)
    else if (entry.operation === 'remove') index.remove('outer', next)
    else if (entry.operation === 'update')
      index.update('outer', { value: offset - stride }, next)
    else
      index.build([...authored].map(([key, value]) => [key, item(key, value)]))
  }
  let counting = false
  let comparisons = 0
  const baseline = new Index<string>(1, new PropRef(['value']), undefined, {
    compareFn(a: unknown, b: unknown) {
      if (counting) comparisons++
      return (
        (typeof a === 'number' ? a : peerNumber) -
        (typeof b === 'number' ? b : peerNumber)
      )
    },
  })
  try {
    initialize(baseline)
    counting = true
    outer(baseline)
  } catch (error) {
    observe('index write and continuation returned', {
      outcome: 'threw',
      stage: 'nonreentrant comparison-count write',
      error:
        error instanceof Error
          ? { name: error.name, message: error.message }
          : String(error),
      triggered: false,
    })
    return
  } finally {
    counting = false
  }
  const cut =
    history.cut === 'first'
      ? 1
      : history.cut === 'last'
        ? comparisons
        : 1 + (history.cut % comparisons)
  let armed = false
  let nested = false
  let calls = 0
  let triggered = false
  const guard = new Error('comparison did not progress')
  const index = new Index<string>(2, new PropRef(['value']), undefined, {
    compareFn(a: unknown, b: unknown) {
      if (armed && !nested) {
        if (++calls > 1024) throw guard
        if (calls === cut || (entry.nested.startsWith('keep') && triggered)) {
          if (!triggered)
            observe('nested index write', {
              name: entry.name,
              cut: history.cut,
            })
          triggered = true
          nested = true
          try {
            if (entry.nested === 'keep add') index.add('peer', peer)
            else if (entry.nested === 'repeat outer add')
              index.add('outer', { value: offset + 2 * stride })
            else if (entry.nested === 'repeat outer remove')
              index.remove('outer', { value: offset + 2 * stride })
            else if (entry.nested === 'keep remove')
              index.remove('absent', peer)
            else if (entry.nested === 'add')
              index.add('independent', { value: offset })
            else if (entry.nested === 'remove') index.remove('peer', peer)
            else
              index.update(
                'peer',
                peer,
                entry.nested === 'keep'
                  ? peer
                  : sameDomain
                    ? { value: peerValue(true) }
                    : {
                        value:
                          entry.nested === 'domain'
                            ? offset + stride
                            : offset - stride,
                      },
              )
          } finally {
            nested = false
          }
        }
      }
      return (
        (typeof a === 'number' ? a : peerNumber) -
        (typeof b === 'number' ? b : peerNumber)
      )
    },
  })
  const probes = probesFor(history).map((value) =>
    value === peerNumber ? peer.value : value,
  )
  const snapshot = () => ({
    count: index.keyCount,
    order: index.takeFromStart(history.width + 3),
    reverse: index.takeReversedFromEnd(history.width + 3),
    exact: probes.map((value) => [...index.equalityLookup(value)].sort()),
  })
  // A product throw is an observation of this valid indexed history. Stop at
  // its original stage: later reads of broken storage must not replace it or
  // escape the shared law checker as an unclassified driver crash.
  let stage = 'initial row writes'
  try {
    initialize(index)
    armed = true
    stage = 'outer write'
    outer(index)
    armed = false
    stage = 'reads after outer write'
    const after = snapshot()
    const repeated = entry.nested.startsWith('repeat outer')
    const domains = () => ({
      count: index.keyCount,
      numeric: index.canOptimizeRangeFor(offset),
      date: index.canOptimizeRangeFor(new Date(offset)),
    })
    const repeatDomainReads = repeated ? [domains()] : undefined
    stage = 'continuation write'
    index.add('continuation', { value: offset + 2 * stride })
    stage = 'reads after continuation write'
    const continued = snapshot()
    const numericRangeDomain = index.canOptimizeRangeFor(offset)
    if (repeatDomainReads) {
      repeatDomainReads.push(domains())
      const retiring = rowsFor(history)
      if (entry.operation === 'remove') retiring.delete('outer')
      retiring.set('continuation', offset + 2 * stride)
      stage = 'identical outer repeat membership retirement'
      for (const [key, value] of retiring) {
        index.remove(key, { value })
        repeatDomainReads.push(domains())
      }
      index.add('foreign', { value: new Date(offset) })
      repeatDomainReads.push(domains())
    }
    observe('index write and continuation returned', {
      outcome: 'returned',
      triggered,
      after,
      continued,
      numericRangeDomain,
      ...(repeatDomainReads ? { repeatDomainReads } : {}),
    })
  } catch (error) {
    observe('index write and continuation returned', {
      outcome: 'threw',
      stage,
      error:
        error instanceof Error
          ? { name: error.name, message: error.message }
          : String(error),
      triggered,
    })
  } finally {
    armed = false
  }
}
export function reachedIndexReentry(
  { scenario: entry }: IndexReentryHistory,
  trace: ReadonlyArray<Observation>,
) {
  const value = trace.find(
    ({ checkpoint }) => checkpoint === 'nested index write',
  )?.value as { name: string; cut: string | number } | undefined
  return value?.name === entry.name &&
    (value.cut === 'first' || value.cut === 'last')
    ? [`${entry.name}: ${value.cut}`]
    : []
}
export function checkIndexReentry(
  history: IndexReentryHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof modelIndexReentry>,
): Verdict {
  const checkpoint = 'index write and continuation returned'
  const actual = trace.find((entry) => entry.checkpoint === checkpoint)?.value
  if (
    typeof actual === 'object' &&
    actual !== null &&
    'outcome' in actual &&
    actual.outcome === 'threw'
  )
    return {
      kind: 'violation',
      law: indexReentryLaw,
      checkpoint,
      difference: 'a valid indexed write or its promised public read threw',
      values: { actual, expected: 'returned' },
    }
  if (
    (history.cut === 'first' || history.cut === 'last') &&
    !reachedIndexReentry(history, trace).includes(
      `${history.scenario.name}: ${history.cut}`,
    )
  )
    return {
      kind: 'violation',
      law: indexReentryLaw,
      checkpoint: 'nested index write',
      difference:
        'the generated construction did not enter its named comparison cut',
    }
  const want = {
    outcome: 'returned',
    triggered: true,
    ...expected,
  }
  return JSON.stringify(actual) === JSON.stringify(want)
    ? { kind: 'pass' }
    : {
        kind: 'violation',
        law: indexReentryLaw,
        checkpoint,
        difference:
          'a comparator write lost row ownership, order or multiplicity, or blocked the outer write',
        values: { actual, expected: want },
      }
}
