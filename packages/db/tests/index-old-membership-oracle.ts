import fc from 'fast-check'
import { BasicIndex } from '../src/indexes/basic-index.js'
import { BTreeIndex } from '../src/indexes/btree-index.js'
import { PropRef } from '../src/query/ir.js'
import type { BaseIndex } from '../src/indexes/base-index.js'
import type { Observation, Verdict } from './oracle-config.js'

/**
 * An owned key and its supplied old value must name the same membership.
 * A wrong old value contradicts the established row; AGENTS requires rejection
 * before releasing that state. An absent key is a valid removal no-op, as is
 * an identical removal repeated after the first completes. These cases do not
 * choose an absent-update or competing-write policy.
 *
 * The model is a flat authored row table. Comparator-equal, exact-different
 * values, another comparator group and a missing exact value distinguish the
 * three contradictory paths. Public count, exact lookup, full forward/reverse
 * order and a next legal write judge preserved state. The coded diagnostic
 * follows error site265; the invariant does not prescribe any other message.
 */
const indexes = ['BasicIndex', 'BTreeIndex'] as const
const cases = [
  'wrong exact',
  'wrong group',
  'missing exact',
  'absent',
  'matching',
  'repeat',
] as const
const modes = ['development', 'production', 'unbundled'] as const
const operations = ['remove', 'update'] as const
const candidates = ['different', 'current', 'claimed old'] as const
export type OldMembershipHistory = {
  index: (typeof indexes)[number]
  scenario: (typeof cases)[number]
  mode: (typeof modes)[number]
  key: number
  offset: number
  width: number
  operation: (typeof operations)[number]
  candidate: (typeof candidates)[number]
}
function legalHistory(history: OldMembershipHistory): OldMembershipHistory {
  // Absence is a removal control. This grammar never chooses a policy for
  // update of an absent key; every authored update starts with an owned row.
  return history.operation === 'update' && history.scenario === 'absent'
    ? { ...history, scenario: 'matching' }
    : history
}
export const oldMembershipArbitrary = fc
  .record({
    index: fc.constantFrom(...indexes),
    scenario: fc.constantFrom(...cases),
    mode: fc.constantFrom(...modes),
    key: fc.integer({ min: -100, max: 100 }),
    offset: fc.integer({ min: -100, max: 100 }),
    width: fc.integer({ min: 2, max: 6 }),
    operation: fc.constantFrom(...operations),
    candidate: fc.constantFrom(...candidates),
  })
  .map(legalHistory, (history) => history as OldMembershipHistory)
function historyName(
  history: Pick<
    OldMembershipHistory,
    'index' | 'mode' | 'scenario' | 'operation' | 'candidate'
  >,
) {
  return history.operation === 'remove'
    ? `${history.index} ${history.mode} old membership ${history.scenario}`
    : `${history.index} ${history.mode} update old membership ${history.scenario}: ${history.candidate}`
}
export const oldMembershipConstructions = indexes.flatMap((index) =>
  modes.flatMap((mode) =>
    operations.flatMap((operation) =>
      cases
        .filter((scenario) => operation === 'remove' || scenario !== 'absent')
        .flatMap((scenario) =>
          (operation === 'remove' ? ['different' as const] : candidates).map(
            (candidate) => ({
              name: historyName({
                index,
                mode,
                scenario,
                operation,
                candidate,
              }),
              build: (history: OldMembershipHistory): OldMembershipHistory => ({
                ...history,
                index,
                mode,
                scenario,
                operation,
                candidate,
              }),
            }),
          ),
        ),
    ),
  ),
)
export const oldMembershipLaw =
  'An owned key with a contradictory old value rejects before membership changes; absent and identical removal commands remain no-ops.'
function input(history: OldMembershipHistory) {
  const base = history.offset * 10
  const claimed =
    history.scenario === 'wrong exact'
      ? base + 1
      : history.scenario === 'wrong group'
        ? base + 20
        : history.scenario === 'missing exact' || history.scenario === 'absent'
          ? base + 3
          : base
  const candidate =
    history.candidate === 'current'
      ? base
      : history.candidate === 'claimed old'
        ? claimed
        : base + 3
  const rows = [
    { key: history.key, value: base },
    ...Array.from({ length: history.width }, (_, at) => ({
      key: history.key + at + 1,
      value: base + 1 + (at % 2),
    })),
    { key: history.key + history.width + 1, value: base + 20 },
  ]
  return {
    rows,
    base,
    probes: [base, base + 1, base + 2, base + 3, base + 4, base + 20],
    absent: history.key + history.width + 2,
    claimed,
    candidate,
    nextValue: base + (history.operation === 'update' ? 4 : 3),
  }
}
function modelRows(
  rows: Array<{ key: number; value: number }>,
  probes: Array<number>,
) {
  const order = [...rows]
    .sort(
      (a, b) =>
        Math.floor(a.value / 10) - Math.floor(b.value / 10) || a.key - b.key,
    )
    .map((row) => row.key)
  return {
    count: rows.length,
    exact: probes.map((value) =>
      rows
        .filter((row) => row.value === value)
        .map((row) => row.key)
        .sort((a, b) => a - b),
    ),
    order,
    reverse: [...order].reverse(),
  }
}
const returned = (value?: unknown) => ({ kind: 'returned', value })
function record(call: () => unknown) {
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
export function modelOldMembership(
  history: OldMembershipHistory,
): Array<Observation> {
  const { rows, candidate, nextValue, probes } = input(history)
  const contradictory =
    history.scenario.startsWith('wrong') || history.scenario === 'missing exact'
  const retired = rows.filter((row) => row.key !== history.key)
  const current = contradictory
    ? rows
    : history.operation === 'update'
      ? rows.map((row) =>
          row.key === history.key ? { ...row, value: candidate } : row,
        )
      : history.scenario === 'matching' || history.scenario === 'repeat'
        ? retired
        : rows
  const next = rows.map((row) =>
    row.key === history.key ? { ...row, value: nextValue } : row,
  )
  const result = contradictory
    ? {
        kind: 'threw',
        name: 'Error',
        message:
          history.mode === 'development'
            ? `Index old value for key ${history.key} does not match its current membership`
            : `TanStack DB error 265 (key=${history.key}): https://tanstack.com/db/latest/docs/errors#error-265`,
      }
    : returned()
  return [
    {
      checkpoint: 'old membership admission',
      value: { result, rows: returned(modelRows(current, probes)) },
    },
    {
      checkpoint: 'legal write after old membership admission',
      value: { result: returned(), rows: returned(modelRows(next, probes)) },
    },
    {
      checkpoint: 'absent removal preserves memberships',
      value: { result: returned(), rows: returned(modelRows(next, probes)) },
    },
    {
      checkpoint: 'identical removal retires one membership',
      value: {
        result: returned(),
        repeated: returned(),
        rows: returned(modelRows(retired, probes)),
      },
    },
  ]
}
export function driveOldMembership(
  history: OldMembershipHistory,
  observe: (checkpoint: string, value: unknown) => void,
): void {
  const { rows, base, probes, absent, claimed, candidate, nextValue } =
    input(history)
  const Index = history.index === 'BasicIndex' ? BasicIndex : BTreeIndex
  const index: BaseIndex<number> = new Index(
    1,
    new PropRef(['value']),
    undefined,
    {
      compareFn: (a: number, b: number) =>
        Math.floor(a / 10) - Math.floor(b / 10),
    },
  )
  const read = () =>
    record(() => ({
      count: index.keyCount,
      exact: probes.map((value) =>
        [...index.equalityLookup(value)].sort((a, b) => a - b),
      ),
      order: index.takeFromStart(history.width + 3),
      reverse: index.takeReversedFromEnd(history.width + 3),
    }))
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'process')
  const environment = typeof process === 'undefined' ? undefined : process.env
  const previousMode = environment?.NODE_ENV
  try {
    for (const row of rows) index.add(row.key, row)
    if (history.mode === 'unbundled')
      Reflect.deleteProperty(globalThis, 'process')
    else if (environment) environment.NODE_ENV = history.mode
    const result = record(() => {
      if (history.operation === 'update') {
        index.update(history.key, { value: claimed }, { value: candidate })
        if (history.scenario === 'repeat')
          index.update(history.key, { value: candidate }, { value: candidate })
      } else {
        index.remove(history.scenario === 'absent' ? absent : history.key, {
          value: claimed,
        })
        if (history.scenario === 'repeat')
          index.remove(history.key, { value: claimed })
      }
    })
    observe('old membership admission', { result, rows: read() })
    const continuation = record(() => {
      if (
        history.operation === 'remove' &&
        (history.scenario === 'matching' || history.scenario === 'repeat')
      )
        index.add(history.key, { value: nextValue })
      else
        index.update(
          history.key,
          {
            value:
              history.operation === 'update' &&
              (history.scenario === 'matching' || history.scenario === 'repeat')
                ? candidate
                : base,
          },
          { value: nextValue },
        )
    })
    observe('legal write after old membership admission', {
      result: continuation,
      rows: read(),
    })
    const missing = record(() => index.remove(absent, { value: nextValue }))
    observe('absent removal preserves memberships', {
      result: missing,
      rows: read(),
    })
    const removed = record(() =>
      index.remove(history.key, { value: nextValue }),
    )
    const repeated = record(() =>
      index.remove(history.key, { value: nextValue }),
    )
    observe('identical removal retires one membership', {
      result: removed,
      repeated,
      rows: read(),
    })
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'process', descriptor)
    else Reflect.deleteProperty(globalThis, 'process')
    if (environment) {
      if (previousMode === undefined) delete environment.NODE_ENV
      else environment.NODE_ENV = previousMode
    }
  }
}
export function reachedOldMembership(
  history: OldMembershipHistory,
  trace: ReadonlyArray<Observation>,
): Array<string> {
  return trace.length === 4 ? [historyName(history)] : []
}
export function checkOldMembership(
  _history: OldMembershipHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReadonlyArray<Observation>,
): Verdict {
  const at = expected.findIndex(
    (entry, index) => JSON.stringify(entry) !== JSON.stringify(trace[index]),
  )
  return at < 0 && trace.length === expected.length
    ? { kind: 'pass' }
    : {
        kind: 'violation',
        checkpoint: expected[Math.max(0, at)]!.checkpoint,
        law: oldMembershipLaw,
        difference:
          'old membership admission, retained rows or legal continuation differs from the authored row table',
        values: { actual: trace[at], expected: expected[at] },
      }
}
