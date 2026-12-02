import fc from 'fast-check'
import { BasicIndex } from '../src/indexes/basic-index.js'
import { BTreeIndex } from '../src/indexes/btree-index.js'
import { PropRef } from '../src/query/ir.js'
import type { BaseIndex } from '../src/indexes/base-index.js'
import type { Observation, Verdict } from './oracle-config.js'

/**
 * Built-in indexes refine a keyed row table at every returned write and read.
 * The primary index-update owner supplies this multimap law. This companion
 * adds domain admission and read boundaries, using authored domain facts and
 * fresh numeric sorts rather than index storage or production classifiers.
 *
 * ```ts
 * index.takeFromStart(0, keep) // -> []
 * index.take(2, cursor, keep) // -> first two kept keys strictly after cursor
 * index.equalityLookup(absent) // -> an empty Set
 * index.canOptimizeRangeFor(10) // -> false while a nonnumeric domain remains
 * ```
 *
 * A repeated same-key, same-value add owns one row. Removing it once removes
 * that row; another identical remove changes nothing. Range admission judges
 * current rows, not the number of API calls. IndexInterface's relational-domain
 * contract and the established number/array and Date/number boundary witnesses
 * supply this rule. Different-value duplicate adds and stale oldItem values
 * are outside these histories.
 *
 * Numeric read histories preserve key order inside comparator-equal groups,
 * exclusive value cursors, filtering before limit, and empty results. Valid
 * operations record exceptions as observations: a thrown read cannot disappear
 * into a harness crash. Custom comparator functions order only finite numbers;
 * no opaque ordering or arbitrary comparator side effect is specified here.
 */

const indexTypes = ['BasicIndex', 'BTreeIndex'] as const
type IndexType = (typeof indexTypes)[number]
const nativeDomains = ['number', 'string', 'boolean', 'bigint', 'date'] as const
type NativeDomain = (typeof nativeDomains)[number]
export type IndexDomain = NativeDomain | 'array' | 'symbol' | 'nullish'

// This is an input-domain law, not production's rangeValueDomains counter.
// Nullish rows introduce no competing relational domain. Unsupported operands
// have no native relational order even when the index is empty.
export function expectedRangeAdmission(
  liveDomains: Iterable<IndexDomain>,
  operand: IndexDomain,
): boolean {
  if (operand === 'nullish') return true
  if (operand === 'array' || operand === 'symbol') return false
  return [...liveDomains].every(
    (domain) => domain === 'nullish' || domain === operand,
  )
}

type ReadResult =
  | { kind: 'returned'; value: unknown }
  | { kind: 'threw'; name: string; message: string }

function returned(value: unknown): ReadResult {
  return { kind: 'returned', value }
}

function recordCall(call: () => unknown): ReadResult {
  try {
    return returned(call())
  } catch (error) {
    return {
      kind: 'threw',
      name: error instanceof Error ? error.name : typeof error,
      message: error instanceof Error ? error.message : String(error),
    }
  }
}

function createIndex(
  type: IndexType,
  compareFn?: (left: number, right: number) => number,
): BaseIndex<number> {
  const options = compareFn ? { compareFn } : undefined
  return type === 'BasicIndex'
    ? new BasicIndex<number>(1, new PropRef(['value']), undefined, options)
    : new BTreeIndex<number>(1, new PropRef(['value']), undefined, options)
}

function domainValue(domain: IndexDomain, value: number): unknown {
  switch (domain) {
    case 'number':
      return value
    case 'string':
      return `value-${value}`
    case 'boolean':
      return value % 2 === 0
    case 'bigint':
      return BigInt(value)
    case 'date':
      return new Date(value)
    case 'array':
      return [value]
    case 'symbol':
      return Symbol.for(`index-domain-${value}`)
    case 'nullish':
      return null
  }
}

const domainFlows = [
  'add',
  'build',
  'clear',
  'repeat',
  'repeat remove',
  'update',
  'same exact update',
] as const
export type RangeAdmissionHistory = {
  index: IndexType
  flow: (typeof domainFlows)[number]
  domain: NativeDomain
  offset: number
  width: number
}
export const rangeAdmissionArbitrary = fc.record({
  index: fc.constantFrom(...indexTypes),
  flow: fc.constantFrom(...domainFlows),
  domain: fc.constantFrom(...nativeDomains),
  offset: fc.integer({ min: -100, max: 100 }),
  width: fc.integer({ min: 2, max: 6 }),
})
export const rangeAdmissionConstructions = indexTypes.flatMap((index) =>
  domainFlows.flatMap((flow) =>
    nativeDomains.map((domain) => ({
      name: `${index} ${flow} tracks ${domain} membership`,
      build: (history: RangeAdmissionHistory): RangeAdmissionHistory => ({
        ...history,
        index,
        flow,
        domain,
      }),
    })),
  ),
)
export const rangeAdmissionLaw =
  'Range admission reflects the relational domains of current keyed rows after add, update, build, clear and identical membership repeats.'

type DomainRow = { key: number; domain: IndexDomain; value: unknown }
type DomainAction =
  | { type: 'add' | 'remove'; row: DomainRow }
  | { type: 'update'; old: DomainRow; row: DomainRow }
  | { type: 'build'; rows: Array<DomainRow> }
  | { type: 'clear' }

// The grammar describes writes to a row table. Both drivers consume the same
// authored values; only the model consumes their declared domain labels.
function domainActions(history: RangeAdmissionHistory): Array<DomainAction> {
  const { offset, width, domain, flow } = history
  const rows = Array.from({ length: width }, (_, key): DomainRow => ({
    key,
    domain,
    value: domainValue(domain, offset + key),
  }))
  const poison: DomainRow = { key: width, domain: 'array', value: [offset] }
  const foreign: DomainRow = {
    key: width + 1,
    domain: domain === 'number' ? 'string' : 'number',
    value: domainValue(domain === 'number' ? 'string' : 'number', offset),
  }
  // Equal-time Dates and numbers share exact lookup identity but have distinct
  // relational domains. Every peer must change before the old domain retires.
  if (flow === 'same exact update') {
    const replacementDomain =
      domain === 'date' ? 'number' : domain === 'number' ? 'date' : domain
    return [
      { type: 'build', rows },
      ...rows.map((old, key): DomainAction => ({
        type: 'update',
        old,
        row: {
          ...old,
          domain: replacementDomain,
          value: domainValue(replacementDomain, offset + key),
        },
      })),
      { type: 'clear' },
      { type: 'add', row: foreign },
    ]
  }
  if (flow === 'update') {
    const changed: DomainRow = { ...foreign, key: rows[0]!.key }
    const unsupported: DomainRow = { ...poison, key: changed.key }
    return [
      { type: 'build', rows },
      { type: 'update', old: rows[0]!, row: changed },
      ...rows.slice(1).map((row): DomainAction => ({ type: 'remove', row })),
      { type: 'update', old: changed, row: unsupported },
      { type: 'update', old: unsupported, row: rows[0]! },
    ]
  }
  if (flow === 'repeat')
    return [
      { type: 'add', row: rows[0]! },
      { type: 'add', row: rows[0]! },
      { type: 'remove', row: rows[0]! },
      { type: 'add', row: foreign },
      { type: 'remove', row: rows[0]! },
    ]
  if (flow === 'repeat remove')
    return [
      { type: 'add', row: rows[0]! },
      { type: 'add', row: rows[1]! },
      { type: 'remove', row: rows[0]! },
      { type: 'remove', row: rows[0]! },
      { type: 'add', row: foreign },
    ]
  if (flow === 'build')
    return [
      { type: 'build', rows },
      { type: 'build', rows: [...rows, poison] },
      { type: 'build', rows: [foreign] },
    ]
  if (flow === 'clear')
    return [
      { type: 'build', rows: [...rows, poison] },
      { type: 'clear' },
      { type: 'add', row: foreign },
    ]
  return [
    ...rows.map((row): DomainAction => ({ type: 'add', row })),
    { type: 'add', row: poison },
    { type: 'remove', row: poison },
  ]
}

const domainProbes: ReadonlyArray<IndexDomain> = [
  ...nativeDomains,
  'array',
  'symbol',
]
export function modelRangeAdmission(
  history: RangeAdmissionHistory,
): Array<Observation> {
  const rows = new Map<number, IndexDomain>()
  return domainActions(history).map((action, step) => {
    if (action.type === 'clear' || action.type === 'build') rows.clear()
    if (action.type === 'build')
      for (const row of action.rows) rows.set(row.key, row.domain)
    if (action.type === 'add') rows.set(action.row.key, action.row.domain)
    if (action.type === 'update') rows.set(action.row.key, action.row.domain)
    if (action.type === 'remove') rows.delete(action.row.key)
    return {
      checkpoint: `range admission after ${step}:${action.type}`,
      value: {
        write: returned(undefined),
        keys: returned(rows.size),
        domains: domainProbes.map((domain) => [
          domain,
          returned(expectedRangeAdmission(rows.values(), domain)),
        ]),
      },
    }
  })
}

export function driveRangeAdmission(
  history: RangeAdmissionHistory,
  observe: (checkpoint: string, value: unknown) => void,
): void {
  const index = createIndex(history.index)
  for (const [step, action] of domainActions(history).entries()) {
    const write = recordCall(() => {
      if (action.type === 'clear') index.clear()
      else if (action.type === 'build')
        index.build(action.rows.map((row) => [row.key, { value: row.value }]))
      else if (action.type === 'update')
        index.update(
          action.row.key,
          { value: action.old.value },
          { value: action.row.value },
        )
      else index[action.type](action.row.key, { value: action.row.value })
    })
    observe(`range admission after ${step}:${action.type}`, {
      write,
      keys: recordCall(() => index.keyCount),
      domains: domainProbes.map((domain) => [
        domain,
        recordCall(() =>
          index.canOptimizeRangeFor(domainValue(domain, history.offset + 10)),
        ),
      ]),
    })
  }
}

const shapes = ['empty', 'single', 'separated', 'ties'] as const
const cursors = ['before', 'first', 'inside', 'last', 'after'] as const
const filters = ['all', 'odd keys', 'none'] as const
export type OrderedReadHistory = {
  index: IndexType
  shape: (typeof shapes)[number]
  cursor: (typeof cursors)[number]
  filter: (typeof filters)[number]
  build: boolean
  width: number
  offset: number
  key: number
  limit: number
}
export const orderedReadArbitrary = fc.record({
  index: fc.constantFrom(...indexTypes),
  shape: fc.constantFrom(...shapes),
  cursor: fc.constantFrom(...cursors),
  filter: fc.constantFrom(...filters),
  build: fc.boolean(),
  width: fc.integer({ min: 3, max: 8 }),
  offset: fc.integer({ min: -20, max: 20 }),
  key: fc.integer({ min: 1, max: 20 }),
  limit: fc.integer({ min: 0, max: 12 }),
})
export const orderedReadConstructions = indexTypes.flatMap((index) => [
  {
    name: `${index} zero limit with accepted rows`,
    build: (history: OrderedReadHistory): OrderedReadHistory => ({
      ...history,
      index,
      shape: 'ties',
      filter: 'all',
      limit: 0,
    }),
  },
  ...cursors.map((cursor) => ({
    name: `${index} exclusive ${cursor} cursor with filtered ties`,
    build: (history: OrderedReadHistory): OrderedReadHistory => ({
      ...history,
      index,
      cursor,
      shape: 'ties',
      filter: 'odd keys',
      limit: history.width + 1,
    }),
  })),
  ...(['empty', 'single', 'separated'] as const).map((shape) => ({
    name: `${index} reads ${shape} membership`,
    build: (history: OrderedReadHistory): OrderedReadHistory => ({
      ...history,
      index,
      shape,
    }),
  })),
  {
    name: `${index} filters every key before applying a zero limit`,
    build: (history: OrderedReadHistory): OrderedReadHistory => ({
      ...history,
      index,
      shape: 'ties',
      filter: 'none',
      limit: 0,
    }),
  },
])
export const orderedReadLaw =
  'Every valid built-in index read returns exact current membership in comparator order, with exclusive cursors, filtering before limit and zero-sized prefixes.'

type NumericRow = { key: number; value: number; position: number }
function readInput(history: OrderedReadHistory) {
  const { shape, width, key, offset } = history
  const count = shape === 'empty' ? 0 : shape === 'single' ? 1 : width
  const rows = Array.from({ length: count }, (_, index): NumericRow => {
    const position = shape === 'ties' ? offset : offset + index
    return {
      key: key + ((index + width - 1) % width),
      position,
      value: shape === 'ties' ? 4 * position + (index % 3) : position,
    }
  })
  const first = rows[0] ?? { position: offset, value: offset }
  const last = rows.at(-1) ?? first
  const cursorPosition =
    history.cursor === 'before'
      ? first.position - 1
      : history.cursor === 'after'
        ? last.position + 1
        : history.cursor === 'last'
          ? last.position
          : history.cursor === 'inside' && shape !== 'ties'
            ? (first.position + last.position) / 2
            : first.position
  const cursorValue = shape === 'ties' ? 4 * cursorPosition + 1 : cursorPosition
  const keep = (rowKey: number) =>
    history.filter === 'all' ||
    (history.filter === 'odd keys' && rowKey % 2 !== 0)
  return { rows, cursorPosition, cursorValue, keep }
}

type ReadPlan = {
  name: string
  expected: unknown
  run: (index: BaseIndex<number>) => unknown
}
function readPlans(history: OrderedReadHistory): Array<ReadPlan> {
  const { rows, cursorPosition, cursorValue, keep } = readInput(history)
  const forward = [...rows].sort(
    (a, b) => a.position - b.position || a.key - b.key,
  )
  const reverse = [...forward].reverse()
  const allowed = history.filter === 'all' ? undefined : keep
  const plans: Array<ReadPlan> = []
  for (const n of new Set([0, 1, history.limit, rows.length + 1])) {
    for (const reversed of [false, true]) {
      const ordered = reversed ? reverse : forward
      plans.push(
        {
          name: `${reversed ? 'reverse' : 'forward'} prefix ${n}`,
          expected: ordered
            .filter((row) => keep(row.key))
            .slice(0, n)
            .map((row) => row.key),
          run: (index) =>
            reversed
              ? index.takeReversedFromEnd(n, allowed)
              : index.takeFromStart(n, allowed),
        },
        {
          name: `${reversed ? 'reverse' : 'forward'} cursor ${n}`,
          expected: ordered
            .filter(
              (row) =>
                keep(row.key) &&
                (reversed
                  ? row.position < cursorPosition
                  : row.position > cursorPosition),
            )
            .slice(0, n)
            .map((row) => row.key),
          run: (index) =>
            reversed
              ? index.takeReversed(n, cursorValue, allowed)
              : index.take(n, cursorValue, allowed),
        },
      )
    }
  }
  const absent = (rows.at(-1)?.value ?? history.offset) + 100
  plans.push({
    name: 'absent exact lookup',
    expected: [],
    run: (index) => [...index.equalityLookup(absent)],
  })
  for (const fromInclusive of [false, true])
    for (const toInclusive of [false, true]) {
      const expected = rows
        .filter(
          (row) =>
            (fromInclusive
              ? row.position >= cursorPosition
              : row.position > cursorPosition) &&
            (toInclusive
              ? row.position <= cursorPosition
              : row.position < cursorPosition),
        )
        .map((row) => row.key)
        .sort((a, b) => a - b)
      plans.push({
        name: `closed range ${fromInclusive}:${toInclusive}`,
        expected,
        run: (index) =>
          [
            ...index.rangeQuery({
              from: cursorValue,
              to: cursorValue,
              fromInclusive,
              toInclusive,
            }),
          ].sort((a, b) => a - b),
      })
    }
  plans.push({
    name: 'complete range',
    expected: rows.map((row) => row.key).sort((a, b) => a - b),
    run: (index) => [...index.rangeQuery({})].sort((a, b) => a - b),
  })
  return plans
}

export function modelOrderedReads(
  history: OrderedReadHistory,
): Array<Observation> {
  return readPlans(history).map(({ name, expected }) => ({
    checkpoint: name,
    value: returned(expected),
  }))
}
export function driveOrderedReads(
  history: OrderedReadHistory,
  observe: (checkpoint: string, value: unknown) => void,
): void {
  const { rows } = readInput(history)
  const index = createIndex(
    history.index,
    history.shape === 'ties'
      ? (left, right) => Math.floor(left / 4) - Math.floor(right / 4)
      : undefined,
  )
  if (history.build)
    index.build(rows.map((row) => [row.key, { value: row.value }]))
  else for (const row of rows) index.add(row.key, { value: row.value })
  for (const { name, run } of readPlans(history))
    observe(
      name,
      recordCall(() => run(index)),
    )
}

export function checkIndexReadDomain(
  _history: unknown,
  trace: ReadonlyArray<Observation>,
  expected: ReadonlyArray<Observation>,
  law: string,
): Verdict {
  for (
    let position = 0;
    position < Math.max(trace.length, expected.length);
    position++
  ) {
    if (
      observationText(trace[position]) === observationText(expected[position])
    )
      continue
    return {
      kind: 'violation',
      checkpoint: expected[position]?.checkpoint ?? trace[position]!.checkpoint,
      law,
      difference:
        'the returned index read, domain admission or valid-operation exception differs from the current row table',
      values: { actual: trace[position], expected: expected[position] },
    }
  }
  return { kind: 'pass' }
}

// Observation records have named fields; their insertion order is not part of
// an index result. Array order remains observable for ordered read results.
function observationText(value: unknown): string | undefined {
  return JSON.stringify(value, (_name, part: unknown) =>
    part !== null && typeof part === 'object' && !Array.isArray(part)
      ? Object.fromEntries(
          Object.entries(part).sort(([left], [right]) =>
            left.localeCompare(right),
          ),
        )
      : part,
  )
}

export function reachedRangeAdmission(
  history: RangeAdmissionHistory,
  trace: ReadonlyArray<Observation>,
): Array<string> {
  return trace.length === domainActions(history).length
    ? [`${history.index} ${history.flow} tracks ${history.domain} membership`]
    : []
}
export function reachedOrderedReads(
  history: OrderedReadHistory,
  trace: ReadonlyArray<Observation>,
): Array<string> {
  if (!trace.some(({ checkpoint }) => checkpoint === 'absent exact lookup'))
    return []
  return [
    ...(history.shape === 'ties' &&
    history.filter === 'all' &&
    history.limit === 0
      ? [`${history.index} zero limit with accepted rows`]
      : []),
    ...(history.shape === 'ties' && history.filter === 'odd keys'
      ? [
          `${history.index} exclusive ${history.cursor} cursor with filtered ties`,
        ]
      : []),
    ...(history.shape !== 'ties'
      ? [`${history.index} reads ${history.shape} membership`]
      : []),
    ...(history.shape === 'ties' &&
    history.filter === 'none' &&
    history.limit === 0
      ? [`${history.index} filters every key before applying a zero limit`]
      : []),
  ]
}

/**
 * A stable comparator can remove a disjoint row during a read. This partial
 * judgment does not choose snapshot timing: an exclusive cursor must exclude
 * the upper row in both the before and after memberships. The model permits
 * any unique subset of the before-membership keys below that cursor. A stale
 * positional bound therefore cannot admit the upper row under either timing.
 */
export const exclusiveReentryArbitrary: fc.Arbitrary<ExclusiveReentryHistory> =
  fc.record({
    offset: fc.integer({ min: -100, max: 100 }),
    step: fc.integer({ min: 2, max: 10 }),
    atUpper: fc.boolean(),
    lowerEdge: fc.boolean(),
    width: fc.integer({ min: 4, max: 64 }),
    useFilter: fc.boolean(),
    limit: fc.integer({ min: 1, max: 8 }),
  })
type ExclusiveReentryHistory = {
  offset: number
  step: number
  atUpper: boolean
  lowerEdge: boolean
  width?: number
  useFilter?: boolean
  limit: number
}
export const exclusiveReentryConstructions = [false, true].flatMap(
  (lowerEdge) =>
    [false, true].map((atUpper) => ({
      name: `reverse exclusive cursor ${atUpper ? 'at' : 'below'} ${lowerEdge ? 'lower' : 'upper'} edge after nested removal`,
      build: (history: ExclusiveReentryHistory): ExclusiveReentryHistory => ({
        ...history,
        atUpper,
        lowerEdge,
        width: 4,
        useFilter: false,
        limit: 8,
      }),
    })),
)
// A pure accepting filter exposes stale traversal work without prescribing
// callback arguments or counts. The same-history work ratio judges the saving.
exclusiveReentryConstructions.push({
  name: 'reverse exclusive cursor with filtered wider membership after nested removal',
  build: (history: ExclusiveReentryHistory): ExclusiveReentryHistory => ({
    ...history,
    lowerEdge: false,
    atUpper: false,
    width: Math.max(16, history.width ?? 4),
    useFilter: true,
    limit: 1,
  }),
})
export const exclusiveReentryLaw =
  'A reverse exclusive cursor excludes rows at or above its value even when a stable comparator removes a disjoint lower row during the read.'

function reentryInput(history: ExclusiveReentryHistory) {
  const values = Array.from(
    { length: history.width ?? 4 },
    (_, position) => history.offset + position * history.step,
  )
  const upper = values[history.lowerEdge ? 1 : values.length - 1]!
  const cursor = upper - (history.atUpper ? 0 : history.step / 2)
  const trigger = history.lowerEdge ? values[0]! : upper
  return { values, trigger, cursor }
}
export function modelExclusiveReentry(
  history: ExclusiveReentryHistory,
): Array<Observation> {
  const { values, cursor } = reentryInput(history)
  return [
    {
      checkpoint: 'reverse cursor after nested disjoint removal',
      value: {
        allowed: values.filter((value) => value < cursor),
        limit: history.limit,
      },
    },
  ]
}
export function driveExclusiveReentry(
  history: ExclusiveReentryHistory,
  observe: (checkpoint: string, value: unknown) => void,
): void {
  const { values, trigger, cursor } = reentryInput(history)
  let armed = false
  let reentered = false
  const index = createIndex('BasicIndex', (left, right) => {
    if (armed && left === trigger && right === cursor) {
      armed = false
      reentered = true
      index.remove(values[0]!, { value: values[0] })
    }
    return left - right
  })
  for (const value of values) index.add(value, { value })
  armed = true
  let filterCalled = false
  const read = recordCall(() =>
    index.takeReversed(
      history.limit,
      cursor,
      history.useFilter
        ? () => {
            filterCalled = true
            return true
          }
        : undefined,
    ),
  )
  observe('reverse cursor after nested disjoint removal', {
    reentered,
    read,
    filterCalled,
  })
}
export function checkExclusiveReentry(
  _history: ExclusiveReentryHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReadonlyArray<Observation>,
): Verdict {
  return checkReenteredBoundedRead(trace, expected, exclusiveReentryLaw)
}

function checkReenteredBoundedRead(
  trace: ReadonlyArray<Observation>,
  expected: ReadonlyArray<Observation>,
  law: string,
): Verdict {
  const actual = trace[0]?.value as
    { reentered: boolean; read: ReadResult } | undefined
  const model = expected[0]!.value as {
    allowed: Array<number>
    required?: Array<number>
    limit: number
  }
  const keys = actual?.read.kind === 'returned' ? actual.read.value : undefined
  if (
    actual?.reentered &&
    Array.isArray(keys) &&
    keys.length <= model.limit &&
    new Set(keys).size === keys.length &&
    keys.every((key) => model.allowed.includes(key)) &&
    (!model.required || model.required.every((key) => keys.includes(key)))
  )
    return { kind: 'pass' }
  return {
    kind: 'violation',
    checkpoint: expected[0]!.checkpoint,
    law,
    difference:
      'the returned read must contain the required keys and satisfy the bound under both permitted membership cuts',
    values: { actual, expected: model },
  }
}

/**
 * Range bounds obey the same admission constraint under legal comparison
 * reentry. An upper-bound comparison removes the lowest row; a lower-bound
 * comparison adds a still lower, disjoint row. Allowed keys come from the union
 * of the before and after memberships, filtered by the authored bound. This
 * model also requires keys common to both eligible tables. With only one changed
 * key, these bounds admit exactly the before or after matching set without
 * selecting membership timing. IndexInterface.rangeQuery returns every match.
 */
type RangeReentryHistory = {
  index: IndexType
  offset: number
  step: number
  side: 'lower' | 'upper'
  relative: 'between' | 'at' | 'outside'
  inclusive: boolean
}
const rangeSides = ['lower', 'upper'] as const
const rangeRelatives = ['between', 'at', 'outside'] as const
export const rangeReentryArbitrary = fc.record({
  index: fc.constantFrom(...indexTypes),
  offset: fc.integer({ min: -100, max: 100 }),
  step: fc.integer({ min: 2, max: 10 }),
  side: fc.constantFrom(...rangeSides),
  relative: fc.constantFrom(...rangeRelatives),
  inclusive: fc.boolean(),
})
export const rangeReentryConstructions = indexTypes.flatMap((index) =>
  rangeSides.flatMap((side) =>
    rangeRelatives.flatMap((relative) =>
      [false, true].map((inclusive) => ({
        name: `${index} ${side} range ${relative} edge ${inclusive ? 'inclusive' : 'exclusive'} after comparison reentry`,
        build: (history: RangeReentryHistory): RangeReentryHistory => ({
          ...history,
          index,
          side,
          relative,
          inclusive,
        }),
      })),
    ),
  ),
)
export const rangeReentryLaw =
  'A range read contains every key eligible at both membership cuts and no key outside their union when a stable comparator writes a disjoint lower row during boundary discovery.'

function rangeReentryInput(history: RangeReentryHistory) {
  const values = Array.from(
    { length: 4 },
    (_, position) => history.offset + position * history.step,
  )
  const first = values[0]!
  const last = values[3]!
  const extra = first - history.step / 2
  const direction = history.side === 'upper' ? -1 : 1
  const cursor =
    (history.side === 'upper' ? last : first) +
    direction *
      (history.relative === 'at'
        ? 0
        : history.relative === 'between'
          ? history.step / 2
          : -history.step / 2)
  return {
    values,
    first,
    extra,
    cursor,
    trigger: history.side === 'upper' ? last : first,
  }
}
export function modelRangeReentry(
  history: RangeReentryHistory,
): Array<Observation> {
  const { values, extra, cursor } = rangeReentryInput(history)
  const after = history.side === 'lower' ? [...values, extra] : values.slice(1)
  const eligible = (rows: Array<number>) =>
    rows.filter((value) =>
      history.side === 'upper'
        ? history.inclusive
          ? value <= cursor
          : value < cursor
        : history.inclusive
          ? value >= cursor
          : value > cursor,
    )
  const beforeKeys = eligible(values)
  const afterKeys = eligible(after)
  return [
    {
      checkpoint: 'range boundary after independent comparison write',
      value: {
        allowed: [...new Set([...beforeKeys, ...afterKeys])],
        required: beforeKeys.filter((key) => afterKeys.includes(key)),
        limit: Math.max(beforeKeys.length, afterKeys.length),
      },
    },
  ]
}
export function driveRangeReentry(
  history: RangeReentryHistory,
  observe: (checkpoint: string, value: unknown) => void,
): void {
  const { values, first, extra, cursor, trigger } = rangeReentryInput(history)
  let armed = false
  let reentered = false
  const index = createIndex(history.index, (left, right) => {
    if (armed && left === trigger && right === cursor) {
      armed = false
      reentered = true
      if (history.side === 'upper') index.remove(first, { value: first })
      else index.add(extra, { value: extra })
    }
    return left - right
  })
  for (const value of values) index.add(value, { value })
  armed = true
  const read = recordCall(() => [
    ...index.rangeQuery(
      history.side === 'upper'
        ? { to: cursor, toInclusive: history.inclusive }
        : { from: cursor, fromInclusive: history.inclusive },
    ),
  ])
  observe('range boundary after independent comparison write', {
    reentered,
    read,
  })
}
export function checkRangeReentry(
  _history: RangeReentryHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReadonlyArray<Observation>,
): Verdict {
  return checkReenteredBoundedRead(trace, expected, rangeReentryLaw)
}
export function reachedRangeReentry(
  history: RangeReentryHistory,
  trace: ReadonlyArray<Observation>,
): Array<string> {
  const actual = trace[0]?.value as { reentered?: boolean } | undefined
  return actual?.reentered
    ? [
        `${history.index} ${history.side} range ${history.relative} edge ${history.inclusive ? 'inclusive' : 'exclusive'} after comparison reentry`,
      ]
    : []
}
export function reachedExclusiveReentry(
  history: ExclusiveReentryHistory,
  trace: ReadonlyArray<Observation>,
): Array<string> {
  const actual = trace[0]?.value as
    { reentered?: boolean; filterCalled?: boolean } | undefined
  return actual?.reentered
    ? [
        `reverse exclusive cursor ${history.atUpper ? 'at' : 'below'} ${history.lowerEdge ? 'lower' : 'upper'} edge after nested removal`,
        ...(!history.lowerEdge &&
        !history.atUpper &&
        (history.width ?? 4) >= 16 &&
        history.limit === 1 &&
        actual.filterCalled
          ? [
              'reverse exclusive cursor with filtered wider membership after nested removal',
            ]
          : []),
      ]
    : []
}

/**
 * Typed `like`/`ilike` requests are unsupported by the built-in indexes. Error
 * sites 100/101 and warning site 216 retain their published development text
 * and production code lines (production-error-messages owner, 2026-10-07/08).
 * Removal uses a deliberately throwing getter as fault injection. The
 * documented warn-and-skip rule leaves a present row intact, so its next valid
 * removal still removes exactly that row. An unevaluable supplied old value is
 * a contradiction: it cannot authorize releasing an established membership
 * (AGENTS fail-fast-before-established-state rule). A failed new expression on
 * a direct update follows the explicit compatibility test from 8ee783d7ae:
 * remove the old row, then reject the candidate with its original cause. This
 * does not promise generic direct-update atomicity. Private preparation owns a
 * different boundary: failed draft writes leave installed rows intact.
 *
 * A flat numeric row table varies exact-sharing and distinct peers. Complete
 * count/exact/forward/reverse observations and a legal continuation distinguish
 * target retirement from dropping peers or retaining an uncounted ghost row.
 */
const diagnosticBoundaries = [
  'like',
  'ilike',
  'removal fault',
  'removal fault present',
  'update old fault',
  'update new fault',
  'update succeeds',
] as const
const diagnosticModes = ['development', 'production', 'unbundled'] as const
export const indexDiagnosticArbitrary = fc.record({
  index: fc.constantFrom(...indexTypes),
  boundary: fc.constantFrom(...diagnosticBoundaries),
  mode: fc.constantFrom(...diagnosticModes),
  key: fc.integer({ min: -100, max: 100 }),
  path: fc.constantFrom('direct' as const, 'prepared' as const),
  peers: fc.integer({ min: 0, max: 4 }),
  sharing: fc.constantFrom('shared' as const, 'distinct' as const),
})
type IndexDiagnosticHistory = {
  index: IndexType
  boundary: (typeof diagnosticBoundaries)[number]
  mode: (typeof diagnosticModes)[number]
  key: number
  path: 'direct' | 'prepared'
  peers: number
  sharing: 'shared' | 'distinct'
}
function diagnosticName(history: IndexDiagnosticHistory) {
  return `${history.index} ${history.mode} ${history.boundary} diagnostic${history.boundary.startsWith('update ') && history.path === 'prepared' ? ' during private preparation' : ''}`
}
export const indexDiagnosticConstructions = indexTypes.flatMap((index) =>
  diagnosticModes.flatMap((mode) =>
    diagnosticBoundaries.flatMap((boundary) =>
      (boundary.startsWith('update ')
        ? (['direct', 'prepared'] as const)
        : (['direct'] as const)
      ).flatMap((path) =>
        (boundary.startsWith('update ')
          ? (['authored', 'shared', 'distinct'] as const)
          : (['authored'] as const)
        ).map((shape) => {
          const suffix = shape === 'authored' ? '' : ` with ${shape} peers`
          return {
            name:
              diagnosticName({
                index,
                mode,
                boundary,
                path,
                key: 0,
                peers: 0,
                sharing: 'shared',
              }) + suffix,
            build: (
              history: IndexDiagnosticHistory,
            ): IndexDiagnosticHistory => ({
              ...history,
              index,
              mode,
              boundary,
              path,
              ...(shape === 'authored' ? {} : { peers: 3, sharing: shape }),
            }),
          }
        }),
      ),
    ),
  ),
)
export const indexDiagnosticLaw =
  'Published index diagnostics retain their cause; removal faults skip the row, old-value contradictions preserve established membership, direct new-expression failures retire only the old target, and failed private preparation preserves installed rows.'
function diagnosticRows(history: IndexDiagnosticHistory) {
  return [
    { key: history.key, value: history.key },
    ...Array.from({ length: history.peers }, (_, at) => ({
      key: history.key + at + 1,
      value:
        history.sharing === 'shared' ? history.key : history.key + 3 + at * 2,
    })),
  ]
}
function diagnosticSnapshot(
  history: IndexDiagnosticHistory,
  rows: Array<{ key: number; value: number }>,
) {
  const order = [...rows]
    .sort((a, b) => a.value - b.value || a.key - b.key)
    .map((row) => row.key)
  return {
    keys: returned(rows.length),
    rangeDomains: [returned(true), returned(rows.length === 0)],
    exact: [
      history.key,
      history.key + 1,
      history.key + 2,
      ...diagnosticRows(history)
        .slice(1)
        .map((row) => row.value),
    ].map((value) =>
      returned(
        rows
          .filter((row) => row.value === value)
          .map((row) => row.key)
          .sort((a, b) => a - b),
      ),
    ),
    ordered: returned(order),
    reverse: returned([...order].reverse()),
  }
}

export function modelIndexDiagnostics(
  history: IndexDiagnosticHistory,
): Array<Observation> {
  const { index, mode, boundary, key } = history
  const warning = boundary.startsWith('removal fault')
  const present = boundary === 'removal fault present'
  const updating = boundary.startsWith('update ')
  const code = warning ? 216 : index === 'BasicIndex' ? 100 : 101
  const kind = warning ? 'warning' : 'error'
  const field = warning ? `key=${key}` : `operation=${JSON.stringify(boundary)}`
  const message =
    mode !== 'development'
      ? `TanStack DB ${kind} ${code} (${field}): https://tanstack.com/db/latest/docs/errors#${kind}-${code}`
      : warning
        ? `Failed to evaluate index expression for key ${key} during removal:`
        : `Operation ${boundary} not supported by ${index}`
  const observations: Array<Observation> = [
    {
      checkpoint: 'published index boundary diagnostic',
      value: {
        processAbsent: mode === 'unbundled',
        ...(updating
          ? {
              result:
                boundary === 'update succeeds'
                  ? returned(undefined)
                  : {
                      kind: 'threw',
                      causeMatches: true,
                      ...(boundary === 'update new fault'
                        ? { candidateDiagnostic: true }
                        : {}),
                    },
              warnings: [],
            }
          : warning
            ? { result: returned(undefined), warnings: [message] }
            : {
                result: { kind: 'threw', name: 'Error', message },
                warnings: [],
              }),
      },
    },
  ]
  if (warning)
    observations.push({
      checkpoint: 'removal fault leaves the row available for valid removal',
      value: {
        retained: {
          keys: returned(present ? 1 : 0),
          exact: returned(present ? [key] : []),
          ordered: returned(present ? [key] : []),
        },
        continuation: returned(undefined),
        removed: {
          keys: returned(0),
          exact: returned([]),
          ordered: returned([]),
        },
      },
    })
  if (updating) {
    const rows = diagnosticRows(history)
    const succeeds = boundary === 'update succeeds'
    const retires = boundary === 'update new fault' && history.path === 'direct'
    const retained = succeeds
      ? rows.map((row) => (row.key === key ? { ...row, value: key + 1 } : row))
      : retires
        ? rows.slice(1)
        : rows
    observations.push({
      checkpoint: 'update expression outcome and legal continuation',
      value: {
        ...(history.path === 'prepared' && succeeds
          ? { beforeInstall: diagnosticSnapshot(history, rows) }
          : {}),
        retained: diagnosticSnapshot(history, retained),
        continuation: returned(undefined),
        updated: diagnosticSnapshot(
          history,
          rows.map((row) =>
            row.key === key ? { ...row, value: key + 2 } : row,
          ),
        ),
      },
    })
  }
  return observations
}
export function driveIndexDiagnostics(
  history: IndexDiagnosticHistory,
  observe: (checkpoint: string, value: unknown) => void,
): void {
  const index = createIndex(history.index)
  const processDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    'process',
  )
  const previousEnvironment =
    typeof process === 'undefined' ? undefined : process.env
  const previousMode = previousEnvironment?.NODE_ENV
  const previousWarn = console.warn
  const warnings: Array<unknown> = []
  let result: unknown
  let processAbsent = false
  let membership: unknown
  const warning = history.boundary.startsWith('removal fault')
  const updating = history.boundary.startsWith('update ')
  const rows = diagnosticRows(history)
  const readUpdate = () => ({
    keys: recordCall(() => index.keyCount),
    rangeDomains: [
      recordCall(() => index.canOptimizeRangeFor(0)),
      recordCall(() => index.canOptimizeRangeFor(new Date(0))),
    ],
    exact: [
      history.key,
      history.key + 1,
      history.key + 2,
      ...rows.slice(1).map((row) => row.value),
    ].map((value) =>
      recordCall(() => [...index.equalityLookup(value)].sort((a, b) => a - b)),
    ),
    ordered: recordCall(() => index.takeFromStart(history.peers + 2)),
    reverse: recordCall(() => index.takeReversedFromEnd(history.peers + 2)),
  })
  const read = () => ({
    keys: recordCall(() => index.keyCount),
    exact: recordCall(() => [...index.equalityLookup(history.key)]),
    ordered: recordCall(() => index.takeFromStart(2)),
  })
  try {
    if (updating) for (const row of rows) index.add(row.key, row)
    else if (history.boundary === 'removal fault present')
      index.add(history.key, { value: history.key })
    if (history.mode === 'unbundled')
      Reflect.deleteProperty(globalThis, 'process')
    else if (previousEnvironment) previousEnvironment.NODE_ENV = history.mode
    processAbsent = typeof process === 'undefined'
    console.warn = (message: unknown) => {
      warnings.push(message)
    }
    if (updating) {
      const fault = new Error('authored update fault')
      const invalid = {
        get value(): never {
          throw fault
        },
      }
      let beforeInstall: unknown
      try {
        const write = (target: BaseIndex<number>) =>
          target.update(
            history.key,
            history.boundary === 'update old fault'
              ? invalid
              : { value: history.key },
            history.boundary === 'update new fault'
              ? invalid
              : { value: history.key + 1 },
          )
        if (history.path === 'prepared') {
          const plan = index.preparePublication(write)
          beforeInstall = readUpdate()
          plan.install()
        } else write(index)
        result = returned(undefined)
      } catch (error) {
        result = {
          kind: 'threw',
          causeMatches:
            error === fault ||
            (error instanceof Error && error.cause === fault),
          ...(history.boundary === 'update new fault'
            ? {
                candidateDiagnostic:
                  error instanceof Error &&
                  (history.mode === 'development'
                    ? error.message ===
                      `Failed to evaluate index expression for key ${history.key}: Error: authored update fault`
                    : error.message.startsWith('TanStack DB error 99 (') &&
                      error.message.includes(`key=${history.key}`)),
              }
            : {}),
        }
      }
      const retained = readUpdate()
      const continuation = recordCall(() => {
        if (
          history.boundary === 'update new fault' &&
          history.path === 'direct'
        )
          index.add(history.key, { value: history.key + 2 })
        else
          index.update(
            history.key,
            {
              value:
                history.boundary === 'update succeeds'
                  ? history.key + 1
                  : history.key,
            },
            { value: history.key + 2 },
          )
      })
      membership = {
        ...(beforeInstall === undefined ? {} : { beforeInstall }),
        retained,
        continuation,
        updated: readUpdate(),
      }
    } else
      result = recordCall(() => {
        if (!warning)
          return index.lookup(history.boundary as 'like' | 'ilike', history.key)
        return index.remove(history.key, {
          get value(): never {
            throw new Error('authored removal fault')
          },
        })
      })
    if (warning) {
      const retained = read()
      const continuation = recordCall(() =>
        index.remove(history.key, { value: history.key }),
      )
      membership = { retained, continuation, removed: read() }
    }
  } finally {
    if (processDescriptor)
      Object.defineProperty(globalThis, 'process', processDescriptor)
    else Reflect.deleteProperty(globalThis, 'process')
    if (previousEnvironment) {
      if (previousMode === undefined) delete previousEnvironment.NODE_ENV
      else previousEnvironment.NODE_ENV = previousMode
    }
    console.warn = previousWarn
  }
  observe('published index boundary diagnostic', {
    result,
    warnings,
    processAbsent,
  })
  if (warning)
    observe(
      'removal fault leaves the row available for valid removal',
      membership,
    )
  if (updating)
    observe('update expression outcome and legal continuation', membership)
}
export function reachedIndexDiagnostics(
  history: IndexDiagnosticHistory,
  trace: ReadonlyArray<Observation>,
): Array<string> {
  return trace.length ===
    (history.boundary.startsWith('removal fault') ||
    history.boundary.startsWith('update ')
      ? 2
      : 1)
    ? [
        diagnosticName(history),
        ...(history.boundary.startsWith('update ') && history.peers === 3
          ? [`${diagnosticName(history)} with ${history.sharing} peers`]
          : []),
      ]
    : []
}

/**
 * An independent write strictly outside an exclusive cursor's eligible side
 * cannot change that cursor's exact prefix. Unlike the admission-only reentry
 * judgments above, both membership cuts have the same eligible ordered rows,
 * so this model can require their first n keys without choosing snapshot timing.
 */
type PrefixReentryHistory = {
  index: IndexType
  reversed: boolean
  change: 'add' | 'remove'
  cut: 'cursor' | 'traversal'
  offset: number
  step: number
  width: number
  limit: number
}
const prefixReentryChanges = ['add', 'remove'] as const
const prefixReentryCuts = ['cursor', 'traversal'] as const
export const prefixReentryArbitrary = fc.record({
  index: fc.constantFrom(...indexTypes),
  reversed: fc.boolean(),
  change: fc.constantFrom(...prefixReentryChanges),
  cut: fc.constantFrom(...prefixReentryCuts),
  offset: fc.integer({ min: -100, max: 100 }),
  step: fc.integer({ min: 2, max: 10 }),
  width: fc.integer({ min: 4, max: 80 }),
  limit: fc.integer({ min: 2, max: 10 }),
})
export const prefixReentryConstructions = indexTypes.flatMap((index) =>
  [false, true].flatMap((reversed) =>
    prefixReentryChanges.flatMap((change) =>
      prefixReentryCuts.map((cut) => ({
        name: `${index} ${reversed ? 'reverse' : 'forward'} exact prefix after irrelevant ${change} during ${cut}`,
        build: (history: PrefixReentryHistory): PrefixReentryHistory => ({
          ...history,
          index,
          reversed,
          change,
          cut,
          limit: 2,
        }),
      })),
    ),
  ),
)
prefixReentryConstructions.push(
  ...[false, true].flatMap((reversed) =>
    prefixReentryChanges.map((change) => ({
      name: `BTreeIndex ${reversed ? 'reverse' : 'forward'} exact prefix after irrelevant ${change} during internal traversal`,
      build: (history: PrefixReentryHistory): PrefixReentryHistory => ({
        ...history,
        index: 'BTreeIndex',
        reversed,
        change,
        cut: 'traversal',
        width: 80,
        limit: 2,
      }),
    })),
  ),
)
export const prefixReentryLaw =
  'An independent comparison write outside the eligible side of an exclusive cursor preserves its exact first n keys.'

function prefixReentryInput(history: PrefixReentryHistory) {
  const values = Array.from(
    { length: history.width },
    (_, position) => history.offset + position * history.step,
  )
  const boundary = values[history.reversed ? values.length - 1 : 0]!
  const direction = history.reversed ? -1 : 1
  const cursor = boundary + (direction * history.step) / 2
  const extra = boundary - direction * history.step
  return { values, boundary, cursor, extra }
}
export function modelPrefixReentry(
  history: PrefixReentryHistory,
): Array<Observation> {
  const { values, cursor } = prefixReentryInput(history)
  const eligible = values.filter((value) =>
    history.reversed ? value < cursor : value > cursor,
  )
  if (history.reversed) eligible.reverse()
  return [
    {
      checkpoint: 'exact prefix after irrelevant comparison write',
      value: returned(eligible.slice(0, history.limit)),
    },
  ]
}
export function drivePrefixReentry(
  history: PrefixReentryHistory,
  observe: (checkpoint: string, value: unknown) => void,
): void {
  const { values, boundary, cursor, extra } = prefixReentryInput(history)
  // A control run chooses an actual comparison after at least one eligible
  // key has passed the filter. It schedules reentry only; the authored row
  // table, never this control result, supplies the expected prefix.
  const comparisons: Array<{ selected: number }> = []
  let selected = 0
  let recording = false
  const control = createIndex(history.index, (left, right) => {
    if (recording) comparisons.push({ selected })
    return left - right
  })
  for (const value of values) control.add(value, { value })
  recording = true
  const controlFilter = () => {
    selected++
    return true
  }
  if (history.reversed)
    control.takeReversed(history.limit, cursor, controlFilter)
  else control.take(history.limit, cursor, controlFilter)
  const target =
    history.cut === 'cursor'
      ? 0
      : comparisons.findIndex((entry) => entry.selected > 0)
  let armed = false
  let comparison = 0
  let selectedBefore = 0
  let visited = 0
  let reentered = false
  const index = createIndex(history.index, (left, right) => {
    if (armed && comparison++ === target) {
      armed = false
      reentered = true
      selectedBefore = visited
      const value = history.change === 'add' ? extra : boundary
      index[history.change](value, { value })
    }
    return left - right
  })
  for (const value of values) index.add(value, { value })
  armed = true
  const filter = () => {
    visited++
    return true
  }
  const read = recordCall(() =>
    history.reversed
      ? index.takeReversed(history.limit, cursor, filter)
      : index.take(history.limit, cursor, filter),
  )
  observe('exact prefix after irrelevant comparison write', {
    reentered,
    read,
    selectedBefore,
    target,
    width: history.width,
  })
}
export function reachedPrefixReentry(
  history: PrefixReentryHistory,
  trace: ReadonlyArray<Observation>,
): Array<string> {
  const actual = trace[0]?.value as
    { reentered?: boolean; selectedBefore?: number } | undefined
  if (
    !actual?.reentered ||
    (history.cut === 'traversal' && !(Number(actual.selectedBefore) > 0))
  )
    return []
  const base = `${history.index} ${history.reversed ? 'reverse' : 'forward'} exact prefix after irrelevant ${history.change} during ${history.cut}`
  return [
    base,
    ...(history.index === 'BTreeIndex' &&
    history.cut === 'traversal' &&
    history.width === 80
      ? [
          `BTreeIndex ${history.reversed ? 'reverse' : 'forward'} exact prefix after irrelevant ${history.change} during internal traversal`,
        ]
      : []),
  ]
}

export function checkPrefixReentry(
  history: PrefixReentryHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReadonlyArray<Observation>,
): Verdict {
  // The control schedules an existing comparison, preserving implementation
  // freedom over how many comparisons the read uses. Named reach separately
  // requires the selected callback, including a genuinely later traversal cut.
  return checkIndexReadDomain(
    history,
    trace.map(({ checkpoint, value }) => ({
      checkpoint,
      value: (value as { read: ReadResult }).read,
    })),
    expected,
    prefixReentryLaw,
  )
}
