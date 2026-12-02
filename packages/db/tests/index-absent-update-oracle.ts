import fc from 'fast-check'
import { BasicIndex } from '../src/indexes/basic-index.js'
import { BTreeIndex } from '../src/indexes/btree-index.js'
import { PropRef } from '../src/query/ir.js'
import type { Observation, Verdict } from './oracle-config.js'

/**
 * An absent update has no selected admission policy. The keyed-row contract
 * still requires a coherent result: rejection preserves rows; a returned call
 * may preserve rows or insert its candidate. Count, exact membership, complete
 * traversal and relational-domain admission must describe that same row table.
 *
 * The model keeps both permitted returned tables. Removing the candidate is a
 * legal command in either world and coalesces them before retiring original
 * rows individually. Domain probes after each retirement expose lost support
 * that an immediately correct traversal alone cannot observe. Number and Date
 * share native order but have distinct relational domains; no custom comparator
 * or implementation domain counter contributes to the expected result.
 */
const indexes = ['BasicIndex', 'BTreeIndex'] as const
const domains = ['number', 'date'] as const
type Domain = (typeof domains)[number]
export type AbsentUpdateHistory = {
  index: (typeof indexes)[number]
  domain: Domain
  candidate: 'same domain' | 'other domain'
  key: number
  offset: number
  width: number
}
export const absentUpdateArbitrary = fc.record({
  index: fc.constantFrom(...indexes),
  domain: fc.constantFrom(...domains),
  candidate: fc.constantFrom('same domain' as const, 'other domain' as const),
  key: fc.integer({ min: -100, max: 100 }),
  offset: fc.integer({ min: -100, max: 100 }),
  width: fc.integer({ min: 1, max: 5 }),
})
function name(
  history: Pick<AbsentUpdateHistory, 'index' | 'domain' | 'candidate'>,
) {
  return `${history.index} absent update coherence ${history.domain} to ${history.candidate}`
}
export const absentUpdateConstructions = indexes.flatMap((index) =>
  domains.flatMap((domain) =>
    (['same domain', 'other domain'] as const).map((candidate) => ({
      name: name({ index, domain, candidate }),
      build: (history: AbsentUpdateHistory): AbsentUpdateHistory => ({
        ...history,
        index,
        domain,
        candidate,
      }),
    })),
  ),
)
export const absentUpdateLaw =
  'Whichever admission outcome an absent update chooses, count, exact rows, traversal and relational-domain admission describe one coherent keyed row table.'
type Row = { key: number; value: number; domain: Domain }
function input(history: AbsentUpdateHistory) {
  const rows: Array<Row> = Array.from({ length: history.width }, (_, at) => ({
    key: history.key + at,
    value: history.offset + at * 2,
    domain: history.domain,
  }))
  const candidate: Row = {
    key: history.key + history.width,
    value: history.offset + history.width * 2,
    domain:
      history.candidate === 'same domain'
        ? history.domain
        : history.domain === 'number'
          ? 'date'
          : 'number',
  }
  const foreign: Row = {
    key: candidate.key + 1,
    value: candidate.value + 2,
    domain: history.domain === 'number' ? 'date' : 'number',
  }
  return {
    rows,
    candidate,
    foreign,
    probes: [...rows, candidate, foreign].map((row) => row.value),
  }
}
function value(row: Pick<Row, 'domain' | 'value'>): number | Date {
  return row.domain === 'number' ? row.value : new Date(row.value)
}
function table(rows: Array<Row>, probes: Array<number>) {
  const order = [...rows]
    .sort((a, b) => a.value - b.value || a.key - b.key)
    .map((row) => row.key)
  return {
    count: rows.length,
    exact: probes.map((probe) =>
      rows
        .filter((row) => row.value === probe)
        .map((row) => row.key)
        .sort((a, b) => a - b),
    ),
    order,
    reverse: [...order].reverse(),
    domains: domains.map((domain) =>
      rows.every((row) => row.domain === domain),
    ),
  }
}
export function modelAbsentUpdate(
  history: AbsentUpdateHistory,
): Array<Observation> {
  const { rows, candidate, foreign, probes } = input(history)
  return [
    {
      checkpoint: 'absent update admission',
      value: {
        unchanged: table(rows, probes),
        inserted: table([...rows, candidate], probes),
      },
    },
    {
      checkpoint: 'discard absent update candidate',
      value: { result: 'returned', rows: table(rows, probes) },
    },
    ...rows.map((_, at) => ({
      checkpoint: `retire original row ${at}`,
      value: { result: 'returned', rows: table(rows.slice(at + 1), probes) },
    })),
    {
      checkpoint: 'foreign domain after original retirement',
      value: { result: 'returned', rows: table([foreign], probes) },
    },
  ]
}
export function driveAbsentUpdate(
  history: AbsentUpdateHistory,
  observe: (checkpoint: string, value: unknown) => void,
): void {
  const { rows, candidate, foreign, probes } = input(history)
  const Index = history.index === 'BasicIndex' ? BasicIndex : BTreeIndex
  const index = new Index<number>(1, new PropRef(['value']))
  const read = () => ({
    count: index.keyCount,
    exact: probes.map((probe) =>
      [...index.equalityLookup(probe)].sort((a, b) => a - b),
    ),
    order: index.takeFromStart(history.width + 3),
    reverse: index.takeReversedFromEnd(history.width + 3),
    domains: domains.map((domain) =>
      index.canOptimizeRangeFor(value({ domain, value: 0 })),
    ),
  })
  const record = (call: () => void) => {
    try {
      call()
      return 'returned'
    } catch {
      return 'threw'
    }
  }
  for (const row of rows) index.add(row.key, { value: value(row) })
  const result = record(() =>
    index.update(
      candidate.key,
      { value: value(rows[0]!) },
      { value: value(candidate) },
    ),
  )
  observe('absent update admission', { result, rows: read() })
  const discarded = record(() =>
    index.remove(candidate.key, { value: value(candidate) }),
  )
  observe('discard absent update candidate', {
    result: discarded,
    rows: read(),
  })
  rows.forEach((row, at) => {
    const retired = record(() => index.remove(row.key, { value: value(row) }))
    observe(`retire original row ${at}`, { result: retired, rows: read() })
  })
  const added = record(() => index.add(foreign.key, { value: value(foreign) }))
  observe('foreign domain after original retirement', {
    result: added,
    rows: read(),
  })
}
export function reachedAbsentUpdate(
  history: AbsentUpdateHistory,
  trace: ReadonlyArray<Observation>,
): Array<string> {
  return trace.length === history.width + 3 ? [name(history)] : []
}
const equal = (left: unknown, right: unknown) =>
  JSON.stringify(left) === JSON.stringify(right)
function compare(
  trace: ReadonlyArray<Observation>,
  expected: ReadonlyArray<Observation>,
): Verdict {
  const actual = trace[0]?.value as
    { result?: string; rows?: unknown } | undefined
  const alternatives = expected[0]!.value as {
    unchanged: unknown
    inserted: unknown
  }
  const admitted =
    actual?.result === 'threw'
      ? equal(actual.rows, alternatives.unchanged)
      : actual?.result === 'returned' &&
        (equal(actual.rows, alternatives.unchanged) ||
          equal(actual.rows, alternatives.inserted))
  const at = !admitted
    ? 0
    : expected.findIndex(
        (entry, position) => position > 0 && !equal(entry, trace[position]),
      )
  return admitted && at < 0 && trace.length === expected.length
    ? { kind: 'pass' }
    : {
        kind: 'violation',
        checkpoint: expected[Math.max(at, 0)]!.checkpoint,
        law: absentUpdateLaw,
        difference:
          'the selected admission outcome or its continuation does not describe a coherent row table',
        values: {
          actual: trace[Math.max(at, 0)],
          expected: expected[Math.max(at, 0)],
        },
      }
}
/** Checker calibration keeps all three lawful alternatives live, without
 * presenting any synthetic alternative as an observed production outcome. */
export function allowedAbsentUpdateTrace(
  expected: ReadonlyArray<Observation>,
  choice: 'no-op' | 'rejection' | 'insertion',
): Array<Observation> {
  const alternatives = expected[0]!.value as {
    unchanged: unknown
    inserted: unknown
  }
  return [
    {
      checkpoint: expected[0]!.checkpoint,
      value: {
        result: choice === 'rejection' ? 'threw' : 'returned',
        rows:
          choice === 'insertion'
            ? alternatives.inserted
            : alternatives.unchanged,
      },
    },
    ...expected.slice(1),
  ]
}
export function checkAbsentUpdate(
  _history: AbsentUpdateHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReadonlyArray<Observation>,
): Verdict {
  for (const choice of ['no-op', 'rejection', 'insertion'] as const) {
    const verdict = compare(
      allowedAbsentUpdateTrace(expected, choice),
      expected,
    )
    if (verdict.kind !== 'pass') return verdict
  }
  return compare(trace, expected)
}
