import fc from 'fast-check'
import { createCollection } from '../src/collection/index.js'
import { BasicIndex } from '../src/indexes/basic-index.js'
import { BTreeIndex } from '../src/indexes/btree-index.js'
import { PropRef } from '../src/query/ir.js'
import { withCollectionCleanup } from './index-update-support.js'
import type {
  BaseIndex,
  IndexComparisonOptions,
} from '../src/indexes/base-index.js'
import type { CompareOptions } from '../src/query/builder/types.js'
import type { SyncConfig } from '../src/types.js'
import type { Observation, Verdict } from './oracle-config.js'

export const preparedOrderLaw =
  'A prepared index write can finish its comparisons if an independent retained write changes order. The caller detects a stale plan and prepares again before installation.'

export const preparedOrderCases = [
  'insert after retained removals',
  'replace after retained removals',
  'insert without a retained write',
  'replace without a retained write',
] as const

export const preparedOrderArbitrary = fc.record({
  scenario: fc.constantFrom(...preparedOrderCases),
  start: fc.integer({ min: -25, max: 25 }),
  width: fc.integer({ min: 8, max: 14 }),
})
export type PreparedOrderHistory = {
  scenario: (typeof preparedOrderCases)[number]
  start: number
  width: number
}

// A sorted numeric row table supplies the memberships and order after each
// independent write. The staged row is visible only after a current plan installs.
export function modelPreparedOrder(history: PreparedOrderHistory) {
  const { scenario, width } = history
  const shrinks = scenario.endsWith('after retained removals')
  const replaces = scenario.startsWith('replace')
  const retained = Array.from({ length: shrinks ? 3 : width }, (_, key) => key)
  return {
    prepared: true,
    current: !shrinks,
    retained,
    proposedMembership: [],
    final: [
      ...retained.filter((key) => !replaces || key !== 0),
      replaces ? 0 : width,
    ],
    atNewValue: [replaces ? 0 : width],
  }
}

export function drivePreparedOrder(
  { scenario, start, width }: PreparedOrderHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const shrinks = scenario.endsWith('after retained removals')
  const replaces = scenario.startsWith('replace')
  const items = Array.from({ length: width }, (_, key) => ({
    value: start + key,
  }))
  const next = { value: start + width }
  const badOperand = new Error(
    'The comparator received a position outside its array',
  )
  let armed = true
  const retained = new BasicIndex<number>(
    1,
    new PropRef(['value']),
    undefined,
    {
      compareFn(left: unknown, right: unknown) {
        if (typeof left !== 'number' || typeof right !== 'number')
          throw badOperand
        if (armed && right === next.value) {
          armed = false
          if (shrinks)
            for (let key = 3; key < width; key++)
              retained.remove(key, items[key])
          observe('prepared order comparison', scenario)
        }
        return left - right
      },
    },
  )
  retained.build(items.map((item, key) => [key, item]))
  const prepare = () =>
    retained.preparePublication((draft) => {
      if (replaces) draft.update(0, items[0], next)
      else draft.add(width, next)
    })
  let staged: ReturnType<typeof prepare> | undefined
  try {
    staged = prepare()
  } catch (error) {
    if (error !== badOperand) throw error
  }
  const snapshot = {
    prepared: staged !== undefined,
    current: staged?.isCurrent() ?? false,
    retained: retained.takeFromStart(width + 1),
    proposedMembership: [...retained.equalityLookup(next.value)],
  }
  if (staged) {
    const current = staged.isCurrent() ? staged : prepare()
    if (!current.isCurrent())
      throw new Error('The retry did not produce a current plan')
    current.install()
  }
  observe('prepared index plan and installed index', {
    ...snapshot,
    final: retained.takeFromStart(width + 1),
    atNewValue: [...retained.equalityLookup(next.value)],
  })
}

export const preparedComparatorLaw =
  'A registered index keeps its resolved order through later prepared sync writes. A new index uses the options it is registered with.'

const indexTypes = ['BasicIndex', 'BTreeIndex'] as const
const optionChanges = [
  'outer options replacement',
  'nested option mutation',
  'locale option mutation',
  'options accessor retired before application',
] as const
const customCollations = (['asc', 'desc'] as const).flatMap((direction) =>
  (['first', 'last'] as const).map((nulls) => ({ direction, nulls })),
)
export const preparedComparatorCases = [
  ...indexTypes.flatMap((type) =>
    optionChanges.map((change) => ({
      type,
      change,
      name: `${type}: ${change}`,
    })),
  ),
  ...indexTypes.map((type) => ({
    type,
    change: 'lexical option mutation' as const,
    name: `${type}: lexical option mutation`,
  })),
  ...indexTypes.flatMap((type) =>
    customCollations.map(({ direction, nulls }) => ({
      type,
      change: 'custom string order' as const,
      direction,
      nulls,
      name: `${type}: custom string order ${direction}, nulls ${nulls}`,
    })),
  ),
]
export const preparedComparatorArbitrary = fc.record({
  scenario: fc.constantFrom(...preparedComparatorCases),
  scale: fc.integer({ min: 1, max: 24 }),
})
export type PreparedComparatorHistory = {
  scenario: (typeof preparedComparatorCases)[number]
  scale: number
}

export function modelPreparedComparator({
  scenario,
}: PreparedComparatorHistory) {
  if (scenario.change === 'custom string order') {
    // The authored reverse alphabet puts z, m, a in that order.
    // Null placement is independent of string order and direction.
    const order = (direction: 'asc' | 'desc') => {
      const strings = direction === 'asc' ? [2, 3, 0] : [0, 3, 2]
      return scenario.nulls === 'first' ? [1, ...strings] : [...strings, 1]
    }
    const retained = order(scenario.direction)
    const added = order(scenario.direction === 'asc' ? 'desc' : 'asc')
    return {
      before: retained.filter((id) => id < 2),
      callbacks: [{ retained, added }],
      retained,
      added,
      fromSecond: retained.slice(retained.indexOf(1)),
      application: 'applied',
      originalDirection: true,
      originalOptionsMatch: true,
      differentComparatorMatches: false,
    }
  }
  const newOrder =
    scenario.change === 'locale option mutation' ? [3, 1, 2, 0] : [3, 2, 1, 0]
  return {
    before: [0, 1],
    callbacks: [{ retained: [0, 1, 2, 3], added: newOrder }],
    retained: [0, 1, 2, 3],
    added: newOrder,
    fromSecond: [1, 2, 3],
    application: 'applied',
    originalDirection: true,
    originalOptionsMatch: true,
  }
}

export async function drivePreparedComparator(
  { scenario, scale }: PreparedComparatorHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  type Row = { id: number; value: number | string | null }
  const locale = scenario.change === 'locale option mutation'
  const custom = scenario.change === 'custom string order'
  const values = custom
    ? [`a${scale}`, null, `z${scale}`, `m${scale}`]
    : locale
      ? ['2x', '10x', '20x', '100x']
      : [scale, scale * 2, scale * 3, scale * 4]
  const reverseAlphabet = (left: string, right: string) =>
    left === right ? 0 : left > right ? -1 : 1
  const rows = values.map((value, id) => ({ id, value }))
  const localeOptions = { numeric: true }
  const options: IndexComparisonOptions = {
    compareOptions: custom
      ? {
          direction: scenario.direction,
          nulls: scenario.nulls,
          stringSort: 'custom',
          compare: reverseAlphabet,
        }
      : locale
        ? {
            direction: 'asc',
            nulls: 'first',
            stringSort: 'locale',
            locale: 'en-US',
            localeOptions,
          }
        : scenario.change === 'lexical option mutation'
          ? { direction: 'asc', nulls: 'first', stringSort: 'lexical' }
          : { direction: 'asc', nulls: 'first' },
  }
  const originalOptions = locale
    ? ({
        ...options.compareOptions!,
        localeOptions: { ...localeOptions },
      } as NonNullable<typeof options.compareOptions>)
    : { ...options.compareOptions! }
  let sync!: Parameters<SyncConfig<Row, number>['sync']>[0]
  const collection = createCollection<Row, number>({
    getKey: (row) => row.id,
    sync: {
      sync(actions) {
        sync = actions
        actions.begin()
        for (const row of rows.slice(0, 2))
          actions.write({ type: 'insert', value: row })
        actions.commit()
        actions.markReady()
      },
    },
  })
  await withCollectionCleanup(collection, async () => {
    await collection.preload()
    const config = {
      indexType: scenario.type === 'BasicIndex' ? BasicIndex : BTreeIndex,
      options,
    }
    const retained = collection.createIndex((row) => row.value, config)
    const before = retained.takeFromStart(4)
    const retiresAccessor =
      scenario.change === 'options accessor retired before application'
    if (custom)
      options.compareOptions = {
        ...originalOptions,
        direction: scenario.direction === 'asc' ? 'desc' : 'asc',
      }
    else if (scenario.change === 'outer options replacement' || retiresAccessor)
      options.compareOptions = { direction: 'desc', nulls: 'first' }
    else if (locale) localeOptions.numeric = false
    else options.compareOptions!.direction = 'desc'
    const added = collection.createIndex((row) => row.value, config)
    const retiredAccessor = new Error(
      'Comparison options were read after registration',
    )
    if (retiresAccessor)
      Object.defineProperty(options, 'compareOptions', {
        get() {
          throw retiredAccessor
        },
      })
    const snapshot = () => ({
      retained: retained.takeFromStart(4),
      added: added.takeFromStart(4),
    })
    const callbacks: Array<ReturnType<typeof snapshot>> = []
    const changes = collection.subscribeChanges(
      () => callbacks.push(snapshot()),
      {
        includeInitialState: false,
      },
    )
    try {
      observe('registered index options changed', scenario.name)
      sync.begin()
      for (const row of rows.slice(2))
        sync.write({ type: 'insert', value: row })
      let application = 'applied'
      try {
        await sync.commit()
      } catch (error) {
        if (error !== retiredAccessor) throw error
        application = 're-read retired accessor'
      }
      observe('ordered index reads after prepared application', {
        before,
        callbacks,
        ...snapshot(),
        fromSecond: [...retained.rangeQuery({ from: values[1] })],
        application,
        originalDirection: retained.matchesDirection(originalOptions.direction),
        originalOptionsMatch: retained.matchesCompareOptions(originalOptions),
        ...(custom && {
          differentComparatorMatches: retained.matchesCompareOptions({
            ...originalOptions,
            stringSort: 'custom',
            compare: (left, right) => reverseAlphabet(left, right),
          } satisfies CompareOptions),
        }),
      })
    } finally {
      changes.unsubscribe()
    }
  })
}

// Synchronous cold registration isolates the licensed comparison-mode work
// check from preload, subscription retention, and other work that reads a
// clock. Both modes still have independently observable order semantics.
export const registrationComparisonCases = indexTypes.flatMap((type) =>
  (['lexical', 'locale'] as const).map((mode) => ({
    type,
    mode,
    name: `${type}: synchronously register ${mode} order`,
  })),
)
export const registrationComparisonArbitrary = fc.record({
  scenario: fc.constantFrom(...registrationComparisonCases),
  suffix: fc.integer({ min: 1, max: 24 }),
})
export type RegistrationComparisonHistory = {
  scenario: (typeof registrationComparisonCases)[number]
  suffix: number
}
export const registrationComparisonLaw =
  'A cold index registers its authored string order and null placement.'

export function modelRegistrationComparison({
  scenario,
}: RegistrationComparisonHistory) {
  return {
    ordered: scenario.mode === 'lexical' ? [3, 2, 1] : [3, 1, 2],
    matches: true,
  }
}

export function driveRegistrationComparison(
  { scenario, suffix }: RegistrationComparisonHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  type Row = { id: number; value: string | null }
  const collection = createCollection<Row, number>({
    getKey: (row) => row.id,
    gcTime: 0,
    sync: { sync() {} },
  })
  const compareOptions: CompareOptions =
    scenario.mode === 'lexical'
      ? { direction: 'asc', nulls: 'first', stringSort: 'lexical' }
      : {
          direction: 'asc',
          nulls: 'first',
          stringSort: 'locale',
          locale: 'en-US',
          localeOptions: { numeric: true },
        }
  const index = collection.createIndex((row) => row.value, {
    indexType: scenario.type === 'BasicIndex' ? BasicIndex : BTreeIndex,
    options: { compareOptions },
  })
  index.build([
    [1, { id: 1, value: `2x${suffix}` }],
    [2, { id: 2, value: `10x${suffix}` }],
    [3, { id: 3, value: null }],
  ])
  observe('cold comparison registration reached', scenario.name)
  observe('cold registered comparison', {
    ordered: index.takeFromStart(3),
    matches: index.matchesCompareOptions(compareOptions),
  })
}

export function reachedPreparedIndex(
  scenario: string,
  checkpoint: string,
  trace: ReadonlyArray<Observation>,
) {
  return trace.some(
    (entry) => entry.checkpoint === checkpoint && entry.value === scenario,
  )
    ? [scenario]
    : []
}

export function checkPreparedIndex(
  law: string,
  checkpoint: string,
  trace: ReadonlyArray<Observation>,
  expected: unknown,
): Verdict {
  const actual = trace.find((entry) => entry.checkpoint === checkpoint)?.value
  return JSON.stringify(actual) === JSON.stringify(expected)
    ? { kind: 'pass' }
    : {
        kind: 'violation',
        law,
        checkpoint,
        difference:
          'The index order or membership disagrees with the rows and resolved order',
        values: { actual, expected },
      }
}

// The point-write owner also reads its private receiver. Exact ownership is a
// flat row table; comparator-equal values 10 and 11 share order position one.
// The sequence retires that group's first owner, then every owner, and reuses
// its values. Identical membership adds/removes repeat without changing the
// row table; different-value duplicate owners and stale old values stay excluded.
export const preparedPointCases = (
  ['BasicIndex', 'BTreeIndex'] as const
).flatMap((index) =>
  (['representative', 'other member'] as const).flatMap((position) =>
    (['same exact value', 'same group', 'other group'] as const).map(
      (change) => ({
        name: `${index}: ${position} replacement with ${change}`,
        index,
        position,
        change,
      }),
    ),
  ),
)
export type PreparedPointHistory = {
  scenario: (typeof preparedPointCases)[number]
  width: number
  laterOffset: number
  singleExact: boolean
  installation?:
    'point' | 'representative' | 'representative reuse' | 'drained' | 'complete'
  prepareContinuation?: boolean
  keyKind?: 'number' | 'NaN'
}
export const preparedPointArbitrary = fc.record({
  scenario: fc.constantFrom(...preparedPointCases),
  width: fc.integer({ min: 16, max: 96 }),
  laterOffset: fc.nat({ max: 95 }),
  singleExact: fc.boolean(),
  installation: fc.constantFrom(
    'point',
    'representative',
    'representative reuse',
    'drained',
    'complete',
  ),
  prepareContinuation: fc.boolean(),
  keyKind: fc.constantFrom('number', 'NaN'),
})
export function preparedPointRows({
  scenario,
  width,
  laterOffset,
}: PreparedPointHistory) {
  const rows = [
    { key: 1, value: 0 },
    ...Array.from({ length: width }, (_, offset) => ({
      key: 1000 + offset,
      value: 10 + (offset % 2),
    })),
    { key: 2, value: 30 },
  ]
  const target =
    rows[
      scenario.position === 'representative'
        ? 1
        : 2 + (laterOffset % (width - 1))
    ]!
  const nextValue =
    scenario.change === 'same exact value'
      ? target.value
      : scenario.change === 'same group'
        ? 21 - target.value
        : 30
  return { rows, target, nextValue }
}
const preparedPointProbeValues = [0, 10, 11, 30]

// The grammar uses role1000 for its first group member. Translating that role
// to NaN varies key identity without copying production group machinery or
// using NaN in the grammar's role arithmetic. Numeric key order places NaN
// after finite numbers (the public compareKeys law). Wire labels preserve it
// through JSON rather than collapsing NaN, null and undefined into one value.
function preparedKey(history: PreparedPointHistory, key: number): number {
  return history.keyKind === 'NaN' && key === 1000 ? NaN : key
}
function keyOrder(a: number, b: number): number {
  if (Number.isNaN(a)) return Number.isNaN(b) ? 0 : 1
  if (Number.isNaN(b)) return -1
  return a - b
}
function keyObservation(key: number): number | 'NaN' {
  return Number.isNaN(key) ? 'NaN' : key
}
export function modelPreparedPointRows(
  rows: ReadonlyArray<{ key: number; value: number }>,
) {
  const order = [...rows]
    .sort(
      (a, b) =>
        Math.floor(a.value / 10) - Math.floor(b.value / 10) ||
        keyOrder(a.key, b.key),
    )
    .map(({ key }) => keyObservation(key))
  return {
    count: rows.length,
    byExact: preparedPointProbeValues.map((value) =>
      rows
        .filter((row) => row.value === value)
        .map(({ key }) => key)
        .sort(keyOrder)
        .map(keyObservation),
    ),
    order,
    reverse: [...order].reverse(),
  }
}
export function readPreparedPoint(index: BaseIndex<number>, width: number) {
  return {
    count: index.keyCount,
    byExact: preparedPointProbeValues.map((value) =>
      [...index.equalityLookup(value)].sort(keyOrder).map(keyObservation),
    ),
    order: index.takeFromStart(width + 4).map(keyObservation),
    reverse: index.takeReversedFromEnd(width + 4).map(keyObservation),
  }
}
type PreparedPointAction =
  | { type: 'add'; key: number; value: number }
  | { type: 'update'; key: number; oldValue: number; value: number }
  | { type: 'remove'; key: number; oldValue: number }
  | { type: 'clear' }

function preparedPointStorage(history: PreparedPointHistory) {
  const { rows, target, nextValue } = preparedPointRows(history)
  const initial = rows.map((row) =>
    history.singleExact && row.key >= 1000
      ? { ...row, value: 10 }
      : row.key === target.key
        ? { ...row, value: nextValue }
        : row,
  )
  const table = new Map(initial.map(({ key, value }) => [key, value]))
  const actions: Array<PreparedPointAction> = []
  const states: Array<ReturnType<typeof modelPreparedPointRows>> = []
  const record = (action: PreparedPointAction) => {
    actions.push(action)
    if (action.type === 'clear') table.clear()
    else if (action.type === 'remove') table.delete(action.key)
    else table.set(action.key, action.value)
    states.push(
      modelPreparedPointRows(
        [...table].map(([key, value]) => ({
          key: preparedKey(history, key),
          value,
        })),
      ),
    )
  }
  const update = (key: number, value: number) =>
    record({ type: 'update', key, oldValue: table.get(key)!, value })
  const remove = (key: number) =>
    record({ type: 'remove', key, oldValue: table.get(key)! })
  update(target.key, 10)
  record({ type: 'add', key: target.key, value: 10 })
  const peer = 1000 + ((target.key - 1000 + 1) % history.width)
  remove(peer)
  record({ type: 'add', key: peer, value: 10 })
  update(peer, 11)
  remove(peer)
  record({ ...actions.at(-1)! })
  record({ type: 'add', key: peer, value: 11 })
  record({ type: 'add', key: peer, value: 11 })
  remove(1000)
  const representativeCut = actions.length
  // Reusing the retired key before its peers retire distinguishes an installed
  // group from an iterator that still remembers the preparation's deletions.
  // The row table judges only public membership, order and live operands.
  if (history.installation === 'representative reuse')
    record({ type: 'add', key: 1000, value: 10 })
  const other = Array.from(
    { length: history.width - 1 },
    (_, key) => 1001 + key,
  )
  const cut = history.laterOffset % other.length
  for (const key of [...other.slice(cut), ...other.slice(0, cut)]) remove(key)
  const drainedCut = actions.length
  record({ type: 'add', key: 1000, value: 10 })
  record({ type: 'add', key: 1001, value: 11 })
  update(1000, 11)
  remove(1000)
  update(1001, 10)
  remove(1001)
  record({ type: 'add', key: 1000, value: 10 })
  remove(2)
  record({ type: 'add', key: 2, value: 11 })
  // Clear an edited receiver, then reuse its keys. The row table is restored
  // before continuation, but every intervening empty/repopulation cut is read.
  record({ type: 'clear' })
  record({ type: 'add', key: 1, value: 0 })
  record({ type: 'add', key: 1000, value: 10 })
  record({ type: 'add', key: 2, value: 11 })
  const privateCount =
    history.installation === 'point'
      ? 1
      : history.installation === 'representative' ||
          history.installation === 'representative reuse'
        ? representativeCut
        : history.installation === 'drained'
          ? drainedCut
          : actions.length
  const installed = states[privateCount - 1]!
  remove(1000)
  update(2, 10)
  record({ type: 'add', key: 1000, value: 11 })
  remove(2)
  update(1000, 30)
  record({ type: 'add', key: 2000 + history.width, value: 30 })
  return { initial, actions, states, installed, privateCount }
}
export function modelPreparedPointStorage(history: PreparedPointHistory) {
  const { initial, states, installed, privateCount } =
    preparedPointStorage(history)
  return {
    retained: modelPreparedPointRows(
      initial.map((row) => ({ ...row, key: preparedKey(history, row.key) })),
    ),
    private: states.slice(0, privateCount),
    installed,
    continued: states.slice(privateCount),
    outcome: 'returned',
  }
}

// This driver is shared with Chromium. The private receiver is read after
// each authored action, while the retained receiver must keep the old table.
// These exhaustive reads occur outside the point-write work counters.
export function drivePreparedPointStorage(
  history: PreparedPointHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const { initial, actions, privateCount } = preparedPointStorage(history)
  const Index =
    history.scenario.index === 'BasicIndex' ? BasicIndex : BTreeIndex
  let readArguments: Array<number> | undefined
  let onComparison: (() => void) | undefined
  const retained = new Index<number>(1, new PropRef(['value']), undefined, {
    compareFn: (a: number, b: number) => {
      if (onComparison) {
        const record = onComparison
        onComparison = undefined
        try {
          record()
        } finally {
          onComparison = record
        }
      }
      readArguments?.push(a, b)
      return Math.floor(a / 10) - Math.floor(b / 10)
    },
  })
  const retainedArguments: Array<Array<number>> = []
  const readInstalled = () => {
    const operands: Array<number> = []
    readArguments = operands
    try {
      const snapshot = readPreparedPoint(retained, history.width)
      retainedArguments.push(operands)
      return snapshot
    } finally {
      readArguments = undefined
    }
  }
  let stage = 'build installed rows'
  try {
    retained.build(initial.map((row) => [preparedKey(history, row.key), row]))
    const prior = readInstalled()
    const reads: Array<ReturnType<typeof readPreparedPoint>> = []
    const retainedReads: Array<ReturnType<typeof readPreparedPoint>> = []
    const callbackReads: Array<{
      before: number
      snapshot: ReturnType<typeof readPreparedPoint>
    }> = []
    const continuingPrivate: Array<ReturnType<typeof readPreparedPoint>> = []
    const continuingRetained: Array<ReturnType<typeof readPreparedPoint>> = []
    const apply = (index: BaseIndex<number>, action: PreparedPointAction) => {
      if (action.type === 'clear') index.clear()
      else if (action.type === 'remove')
        index.remove(preparedKey(history, action.key), {
          value: action.oldValue,
        })
      else if (action.type === 'update')
        index.update(
          preparedKey(history, action.key),
          { value: action.oldValue },
          { value: action.value },
        )
      else index.add(preparedKey(history, action.key), { value: action.value })
    }
    stage = 'private group writes and reads'
    const preparation = retained.preparePublication((draft) => {
      for (const action of actions.slice(0, privateCount)) {
        onComparison = () =>
          callbackReads.push({
            before: -1,
            snapshot: readPreparedPoint(retained, history.width),
          })
        try {
          apply(draft, action)
        } finally {
          onComparison = undefined
        }
        reads.push(readPreparedPoint(draft, history.width))
        retainedReads.push(readInstalled())
      }
    })
    stage = 'install private group writes'
    preparation.install()
    const installed = readInstalled()
    stage = 'continue after group installation'
    const continued = actions.slice(privateCount).map((action, offset) => {
      if (history.prepareContinuation) {
        const next = retained.preparePublication((draft) => {
          onComparison = () =>
            callbackReads.push({
              before: privateCount + offset - 1,
              snapshot: readPreparedPoint(retained, history.width),
            })
          try {
            apply(draft, action)
          } finally {
            onComparison = undefined
          }
          continuingPrivate.push(readPreparedPoint(draft, history.width))
          continuingRetained.push(readPreparedPoint(retained, history.width))
        })
        next.install()
      } else apply(retained, action)
      return readInstalled()
    })
    observe('private group ownership and installation', {
      retained: prior,
      private: reads,
      retainedReads,
      installed,
      continued,
      outcome: 'returned',
      readArguments: retainedArguments,
      callbackReads,
      continuingPrivate,
      continuingRetained,
    })
  } catch (error) {
    observe('private group ownership and installation', {
      outcome: 'threw',
      stage,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}
export function checkPreparedPointStorage(
  history: PreparedPointHistory,
  trace: ReadonlyArray<Observation>,
): Verdict {
  const checkpoint = 'private group ownership and installation'
  const recorded = trace.find((entry) => entry.checkpoint === checkpoint)
    ?.value as
    | (Record<string, unknown> & {
        readArguments?: Array<Array<number>>
        callbackReads?: Array<{
          before: number
          snapshot: ReturnType<typeof modelPreparedPointRows>
        }>
      })
    | undefined
  const { readArguments, callbackReads, ...actual } = recorded ?? {}
  const expected = modelPreparedPointStorage(history)
  const want = {
    retained: expected.retained,
    private: expected.private,
    retainedReads: expected.private.map(() => expected.retained),
    installed: expected.installed,
    continued: expected.continued,
    outcome: expected.outcome,
    continuingPrivate: history.prepareContinuation ? expected.continued : [],
    continuingRetained: history.prepareContinuation
      ? [expected.installed, ...expected.continued.slice(0, -1)]
      : [],
  }
  // A published group's comparator may use any still-live exact value.
  // Callback count and the chosen owner remain free. Retired operands are
  // observable through the caller-supplied comparator, not a private marker.
  const argumentStates = [
    expected.retained,
    ...expected.private.map(() => expected.retained),
    expected.installed,
    ...expected.continued,
  ]
  const argumentsAreLive =
    readArguments?.length === argumentStates.length &&
    readArguments.every((operands, index) => {
      const state = argumentStates[index]!
      const live = new Set(
        preparedPointProbeValues.filter(
          (_value, at) => state.byExact[at]!.length > 0,
        ),
      )
      return operands.every((value) => live.has(value))
    })
  const allStates = [...expected.private, ...expected.continued]
  const callbacksAreIsolated =
    callbackReads &&
    callbackReads.every(
      ({ before, snapshot }) =>
        JSON.stringify(snapshot) ===
        JSON.stringify(before < 0 ? expected.retained : allStates[before]),
    )
  return argumentsAreLive &&
    callbacksAreIsolated &&
    JSON.stringify(actual) === JSON.stringify(want)
    ? { kind: 'pass' }
    : {
        kind: 'violation',
        law: 'Private prepared index rows refine their authored row Map while retained rows stay installed',
        checkpoint,
        difference:
          'private group ownership, retained isolation or installed continuation differs from the row table',
        values: { actual, expected: want },
      }
}
