export type Scope = 'full' | 'exact'
export type Lease = 'full' | 'earlier' | 'later' | 'forced'
export type LeaseRow = { id: string; group: 'a' | 'b'; value: number }

export type Acquire = {
  kind: 'acquire'
  lease: Lease
  scope: Scope
  refetch: boolean
  receiver: 'live' | 'adapter'
}
export type Step =
  | Acquire
  | { kind: 'release'; lease: Lease }
  | { kind: 'release-listener' }
  | { kind: 'refresh' }

type LeaseProgram = {
  keyMode: 'static' | 'function'
  foreignListener: boolean
  steps: Array<Step>
}

const release = (lease: Lease): Step => ({ kind: 'release', lease })
const refresh = { kind: 'refresh' } as const
export const leaseScenarios = [
  'static full reuse',
  'authored exact identity',
  'full-backed peers beside a forced exact lease',
  'exact peers after the full lease retires',
  'external listener outlives the full lease',
  'an applied full-key peer',
] as const

export type LeaseHistory = {
  scenario: (typeof leaseScenarios)[number]
  reversePeers: boolean
  value: number
}

/** Resolve bounded constructions to only their authored actions. */
export function leaseProgram(history: LeaseHistory): LeaseProgram {
  const foreignListener =
    history.scenario === 'external listener outlives the full lease'
  const receiver =
    foreignListener || history.scenario === 'an applied full-key peer'
      ? 'adapter'
      : 'live'
  const acquire = (lease: Lease, scope: Scope, refetch = false): Acquire => ({
    kind: 'acquire',
    lease,
    scope,
    refetch,
    receiver: refetch ? 'adapter' : receiver,
  })
  const full = acquire('full', 'full')
  const exact = acquire('earlier', 'exact')
  const [retiring, surviving] = history.reversePeers
    ? (['earlier', 'later'] as const)
    : (['later', 'earlier'] as const)
  const program = (steps: Array<Step>): LeaseProgram => ({
    keyMode:
      history.scenario === 'authored exact identity' ? 'function' : 'static',
    foreignListener,
    steps,
  })
  switch (history.scenario) {
    case 'static full reuse':
    case 'authored exact identity':
      return program([
        full,
        exact,
        release('full'),
        refresh,
        release('earlier'),
      ])
    case 'full-backed peers beside a forced exact lease':
      return program([
        full,
        exact,
        acquire('forced', 'exact', true),
        acquire('later', 'exact'),
        release('forced'),
        release(retiring),
        release('full'),
        refresh,
        release(surviving),
      ])
    case 'exact peers after the full lease retires':
      return program([
        exact,
        full,
        acquire('later', 'exact'),
        release('full'),
        refresh,
        release(retiring),
        release(surviving),
      ])
    case 'external listener outlives the full lease':
      return program([
        full,
        release('full'),
        exact,
        { kind: 'release-listener' },
        refresh,
        release('earlier'),
      ])
    case 'an applied full-key peer':
      return program([
        full,
        acquire('later', 'full'),
        release('full'),
        refresh,
        release('later'),
      ])
  }
}

export function leaseProviderRows(
  value: number,
  refreshed: boolean,
): Array<LeaseRow> {
  const rows: Array<LeaseRow> = [
    { id: 'a', group: 'a', value },
    { id: 'b', group: 'b', value },
  ]
  if (refreshed) rows.push({ id: 'next-a', group: 'a', value: value + 1 })
  return rows
}

export const encodeLeaseRows = (rows: Iterable<LeaseRow>) =>
  Array.from(rows, ({ id, value }) => [id, value] as const).sort(([a], [b]) =>
    a.localeCompare(b),
  )
