import fc from 'fast-check'
import { createCollection } from '../src/collection/index.js'
import { BasicIndex } from '../src/indexes/basic-index.js'
import { BTreeIndex } from '../src/indexes/btree-index.js'
import { PropRef } from '../src/query/ir.js'
import { withCollectionCleanup } from './index-update-support.js'
import type { IndexComparisonOptions } from '../src/indexes/base-index.js'
import type { SyncConfig } from '../src/types.js'
import type { Observation, Verdict } from './oracle-config.js'

export const preparedOrderLaw =
  'A prepared index write can finish its comparisons if an independent retained write changes order. The stale plan cannot install.'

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
export const preparedComparatorCases = indexTypes.flatMap((type) =>
  optionChanges.map((change) => ({ type, change, name: `${type}: ${change}` })),
)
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
  type Row = { id: number; value: number | string }
  const locale = scenario.change === 'locale option mutation'
  const values = locale
    ? ['2x', '10x', '20x', '100x']
    : [scale, scale * 2, scale * 3, scale * 4]
  const rows = values.map((value, id) => ({ id, value }))
  const localeOptions = { numeric: true }
  const options: IndexComparisonOptions = {
    compareOptions: locale
      ? {
          direction: 'asc',
          nulls: 'first',
          stringSort: 'locale',
          locale: 'en-US',
          localeOptions,
        }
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
    if (scenario.change === 'outer options replacement' || retiresAccessor)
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
        originalDirection: retained.matchesDirection('asc'),
        originalOptionsMatch: retained.matchesCompareOptions(originalOptions),
      })
    } finally {
      changes.unsubscribe()
    }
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
