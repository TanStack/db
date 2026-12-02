import fc from 'fast-check'
import { differs, pass, violation } from '../../db/tests/oracle-property.js'
import {
  encodeLeaseRows,
  leaseProviderRows,
} from './full-source-lease-history-oracle.js'
import type { Observation } from '../../db/tests/oracle-property.js'

export type HeldFullHistory = { priorFull: boolean; value: number }
export type HeldFullFact = {
  requests: Array<'full' | 'exact'>
  blocker?: string
  accepted?: string
  applied?: string
  narrow: string
  rows: ReturnType<typeof encodeLeaseRows>
  settlementRows?: ReturnType<typeof encodeLeaseRows>
}

export const fullSourceApplicationLaw = {
  statement:
    'a narrower load settles only after its establishing answer applies',
  authority:
    'LoadSubsetFn, SyncAppliedReceipt and Query collection guide, QueryFn and Predicate Push-Down.',
  limits:
    'Initial and replacement full replies behind an unrelated persisting transaction in one real Query Collection. The narrower load may wait or apply an exact answer.',
}

const state = (priorFull: boolean) =>
  priorFull
    ? 'replacement full reply accepted and held'
    : 'initial full reply accepted and held'

export const fullSourceApplicationHistories = {
  arbitrary: fc.record({
    priorFull: fc.boolean(),
    value: fc.integer({ min: 1, max: 100 }),
  }),
  fixedSeeds: [20261201],
  runs: 6,
  states: [state(false), state(true)],
  constructed: [false, true].map((priorFull) => ({
    name: state(priorFull),
    enters: [state(priorFull)],
    build: (base: HeldFullHistory): HeldFullHistory => ({ ...base, priorFull }),
  })),
}

export function modelHeldFull(history: HeldFullHistory) {
  const original = history.priorFull
    ? leaseProviderRows(history.value, false)
    : []
  return {
    before: encodeLeaseRows(original),
    narrow: encodeLeaseRows(
      leaseProviderRows(history.value, true).filter((row) => row.group === 'a'),
    ),
    full: encodeLeaseRows(leaseProviderRows(history.value, true)),
    fullRequests: history.priorFull ? 2 : 1,
  }
}

const facts = (trace: ReadonlyArray<Observation>, checkpoint: string) =>
  trace.find((entry) => entry.checkpoint === checkpoint)?.value as
    HeldFullFact | undefined

export function reachedHeldFull(
  history: HeldFullHistory,
  trace: ReadonlyArray<Observation>,
) {
  const held = facts(trace, 'full answer held')
  return held?.blocker === 'persisting' &&
    held.accepted === 'fulfilled' &&
    held.applied === 'pending'
    ? [state(history.priorFull)]
    : []
}

/** The snapshot at the narrow receipt distinguishes early fulfillment from
 * correct eventual rows. Exact work may establish the same narrow result
 * earlier. The held full receipt and old authoritative rows identify the
 * application cut independently of the narrower load's behavior.
 */
export function checkHeldFull(
  history: HeldFullHistory,
  trace: ReadonlyArray<Observation>,
  expected = modelHeldFull(history),
) {
  const law = fullSourceApplicationLaw.statement
  const before = facts(trace, 'full answer held')
  const after = facts(trace, 'narrow answer settled')
  if (!before || !after || reachedHeldFull(history, trace).length === 0)
    return violation(
      'full answer held',
      'the full provider answer did not establish an accepted pending receipt',
      law,
    )
  const wrongHeldRows = differs(
    'full answer held',
    law,
    before.rows,
    expected.before,
  )
  if (wrongHeldRows) return wrongHeldRows
  if (before.narrow === 'fulfilled' && !before.requests.includes('exact'))
    return violation(
      'full answer held',
      'the narrower load fulfilled while its only establishing receipt was pending',
      law,
    )
  if (after.applied !== 'fulfilled' || after.narrow !== 'fulfilled')
    return violation(
      'narrow answer settled',
      'full application or the narrower load did not fulfill',
      law,
    )
  const exactRows = after.settlementRows?.filter(([key]) => key !== 'b')
  return (
    differs('narrow receipt fulfillment', law, exactRows, expected.narrow) ??
    differs('narrow answer settled', law, after.rows, expected.full) ??
    differs(
      'full request count',
      law,
      after.requests.filter((request) => request === 'full').length,
      expected.fullRequests,
    ) ??
    pass
  )
}
