/**
 * A complete applied static full-source answer can serve a narrower demand
 * while its observer lease remains active. Forced refetch and authored Query
 * keys retain their requested identities. Equal ordinary demands share work
 * and every released lease leaves its surviving peers able to refresh.
 *
 * Authority: Query collection guide, QueryFn and Predicate Push-Down and How
 * LoadSubsetOptions Are Passed; LoadSubsetFn and UnloadSubsetFn; the Query
 * source reuse review. The ledger records which result each authored lease
 * holds. It has no observer map, refcounts, or cache classification rules.
 */
import fc from 'fast-check'
import { differs, pass, violation } from '../../db/tests/oracle-property.js'
import {
  encodeLeaseRows,
  leaseProgram,
  leaseProviderRows,
  leaseScenarios,
} from './full-source-lease-history-oracle.js'
import type { Observation } from '../../db/tests/oracle-property.js'

import type {
  Acquire,
  Lease,
  LeaseHistory,
  Scope,
  Step,
} from './full-source-lease-history-oracle.js'

export const fullSourceLeaseLaw = {
  statement:
    'active Query leases retain their rows and their provider authority',
  authority:
    'Query collection guide, QueryFn and Predicate Push-Down and How LoadSubsetOptions Are Passed; LoadSubsetFn and UnloadSubsetFn.',
  limits:
    'One Query Collection, two provider groups, active subscriptions and a separate Query listener. No arbitrary provider, cursor, transport retry, or native persistence.',
}

export const fullSourceLeaseHistories = {
  arbitrary: fc.record({
    scenario: fc.constantFrom(...leaseScenarios),
    reversePeers: fc.boolean(),
    value: fc.integer({ min: 1, max: 100 }),
  }),
  fixedSeeds: [20261201],
  runs: 12,
  states: [...leaseScenarios],
  constructed: leaseScenarios.map((scenario) => ({
    name: scenario,
    enters: [scenario],
    build: (base: LeaseHistory): LeaseHistory => ({ ...base, scenario }),
  })),
}

type RowKeys = ReturnType<typeof encodeLeaseRows>
type Request = { scope: Scope; identity: 'base' | 'authored' | 'derived' }
type Outcome = 'fulfilled' | 'rejected' | 'threw' | 'pending'

export type LeaseCut = {
  kind: Step['kind']
  lease?: Lease
  work: Array<Request>
  outcome?: Outcome
  error?: string
  rows?: RowKeys
  liveQueryRows: Partial<Record<Lease, RowKeys>>
  listener?: boolean
}

type ActiveLease = { demand: Acquire; grant: Scope }

/** Every acquisition in this ledger settles before the next step. Equal
 * ordinary demands keep the scope they already share, including when a forced
 * lease for the same scope overlaps them. A new static narrow demand can
 * reuse an active full grant when no exact grant already serves its scope.
 */
function grantedScope(
  demand: Acquire,
  active: ReadonlyArray<ActiveLease>,
  keyMode: 'static' | 'function',
): Scope {
  if (demand.refetch || demand.scope === 'full' || keyMode === 'function')
    return demand.scope

  const ordinaryPeer = active.find(
    ({ demand: peer }) => !peer.refetch && peer.scope === demand.scope,
  )
  if (ordinaryPeer) return ordinaryPeer.grant

  const grants = active.map(({ grant }) => grant)
  return grants.includes('full') && !grants.includes(demand.scope)
    ? 'full'
    : demand.scope
}

/** The ledger derives work and the union of granted rows from authored
 * requests. Each live receiver projects the union to its own demand.
 */
export function modelFullSourceLease(history: LeaseHistory) {
  const { keyMode, foreignListener, steps } = leaseProgram(history)
  const activeLeases = new Map<Lease, ActiveLease>()
  let listener = foreignListener
  let refreshed = false
  const request = (scope: Scope): Request => ({
    scope,
    identity:
      scope === 'full'
        ? 'base'
        : keyMode === 'function'
          ? 'authored'
          : 'derived',
  })
  return steps.map((step): LeaseCut => {
    let work: Array<Request> = []
    if (step.kind === 'acquire') {
      const active = [...activeLeases.values()]
      const grant = grantedScope(step, active, keyMode)
      if (step.refetch || !active.some((lease) => lease.grant === grant))
        work = [request(grant)]
      activeLeases.set(step.lease, { demand: step, grant })
    }
    if (step.kind === 'release') activeLeases.delete(step.lease)
    if (step.kind === 'release-listener') listener = false
    const grants = new Set([...activeLeases.values()].map(({ grant }) => grant))
    if (step.kind === 'refresh') {
      refreshed = true
      work = [...grants].map(request)
    }
    const rows = leaseProviderRows(history.value, refreshed).filter((row) =>
      row.group === 'a'
        ? activeLeases.size > 0
        : !foreignListener && grants.has('full'),
    )
    const liveQueryRows: LeaseCut['liveQueryRows'] = {}
    for (const [lease, { demand }] of activeLeases) {
      if (demand.receiver === 'live')
        liveQueryRows[lease] = encodeLeaseRows(
          rows.filter((row) => demand.scope === 'full' || row.group === 'a'),
        )
    }
    return {
      kind: step.kind,
      lease: 'lease' in step ? step.lease : undefined,
      work,
      outcome:
        step.kind === 'acquire' || step.kind === 'refresh'
          ? 'fulfilled'
          : undefined,
      rows:
        foreignListener && activeLeases.size === 0
          ? undefined
          : encodeLeaseRows(rows),
      liveQueryRows,
      listener: foreignListener ? listener : undefined,
    }
  })
}

const cut = (trace: ReadonlyArray<Observation>, index: number) =>
  trace.find(({ checkpoint }) => checkpoint === 'lease cut ' + (index + 1))
    ?.value as LeaseCut | undefined

// Reach is the executed acquisition/release cut and the actual foreign
// subscription where required. Work and row correctness remain judgments.
export function reachedFullSourceLease(
  history: LeaseHistory,
  trace: ReadonlyArray<Observation>,
) {
  const { steps, foreignListener } = leaseProgram(history)
  const reachedSteps = steps.every((step, index) => {
    const observed = cut(trace, index)
    return (
      observed?.kind === step.kind &&
      (step.kind !== 'acquire' || observed.lease === step.lease)
    )
  })
  const listener = cut(trace, 0)?.listener
  return reachedSteps && (!foreignListener || listener)
    ? [history.scenario]
    : []
}

export function checkFullSourceLease(
  history: LeaseHistory,
  trace: ReadonlyArray<Observation>,
  expected = modelFullSourceLease(history),
) {
  for (const [index, owed] of expected.entries()) {
    const observed = cut(trace, index)
    const checkpoint = 'lease cut ' + (index + 1) + ' ' + owed.kind
    if (!observed)
      return violation(
        checkpoint,
        'missing lease observation',
        fullSourceLeaseLaw.statement,
      )
    const law = fullSourceLeaseLaw.statement
    const { error: _error, ...facts } = observed
    const difference = differs(checkpoint, law, facts, owed)
    if (difference) {
      return observed.error && difference.kind === 'violation'
        ? {
            ...difference,
            difference: difference.difference + ' (' + observed.error + ')',
          }
        : difference
    }
  }
  return pass
}
