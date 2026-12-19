/**
 * One persisted reload observes one durable revision. A peer's atomic commit
 * changes rows and collection metadata together; publication cannot combine
 * metadata or demanded rows from different revisions. Authority: R5-007,
 * recorded in oracle-coverage.md by #1846 (510cb538c), and the glossary's
 * coherent public snapshot/publication law. The #2096 four-oracle review
 * explicitly retained the multi-subset, intervening-peer-write gap.
 *
 * This is an atomic-view law, not a requirement to call a particular adapter
 * method. The model permits either complete revision read during the reload.
 * Its only state is the authored relation at each atomic peer commit. Numeric
 * revisions here label those authored commits; they are not cache generations,
 * coordinator terms, or production row-version counters.
 *
 * The retirement property shares this reload lifetime. On a host that opts
 * in, it also owns the refused-read law: when the scoped adapter refuses a
 * reload read, hydration rejects with the adapter's own Error object, never a
 * wrapper, a same-message copy, or a fulfilled scope. Authority: maintainer
 * decision 2026-12-18, a refused adapter read rejects hydration with the
 * adapter's own error.
 *
 * Limits: two active demands on one on-demand Collection, a peer commit or
 * native reset/replacement during reload, whole rows, and collection metadata not written by the
 * receiving source. Demand is filtered or an ordered window. Protected seeds,
 * same-run source writes, row metadata, and provider transport have other owners.
 */
import fc from 'fast-check'

export const ATOMIC_RELOAD_METADATA_KEY = `oracle:atomic-subset-reload`
export const atomicReloadRoutes = [`notice`, `gap`, `reset`] as const
export const atomicReloadDemands = [`filtered`, `paginated`, `cursor`] as const
export const atomicReloadCuts = [`metadata`, `subset`] as const
export const atomicReloadPeerChanges = [`commit`, `reset`] as const
export const atomicReloadReadModes = [`legacy`, `atomic`] as const

export type AtomicReloadHistory = {
  route: (typeof atomicReloadRoutes)[number]
  demand: (typeof atomicReloadDemands)[number]
  cut: (typeof atomicReloadCuts)[number]
  peerChange: (typeof atomicReloadPeerChanges)[number]
  readMode: (typeof atomicReloadReadModes)[number]
  base: number
  limit: 1 | 2
  offset: 0 | 1
  descending: boolean
  cursorRank: number
  firstGroup: `a` | `b`
  /** Cleanup starts while the legacy after-read certificate is withheld. */
  retirement?: `cleanup-after-certificate`
  /** The scoped adapter refuses the reload's seam read after it completes. */
  refusesRead?: boolean
}
export type AtomicReloadRow = {
  id: string
  group: string
  rank: number
  value: number
}
export type AtomicReloadSnapshot = {
  rows: Array<AtomicReloadRow>
  metadata: unknown
}
export type AtomicReloadObservation = AtomicReloadSnapshot & {
  checkpoint: string
  subscriberRows: Array<AtomicReloadRow>
}
export type AtomicReloadResult = {
  observations: Array<AtomicReloadObservation>
  reached: Array<string>
  intervention?: `metadata` | `subset` | `atomic`
  certificates?: {
    before: { rowVersion: number; resetEpoch: number }
    after: { rowVersion: number; resetEpoch: number }
  }
  retirement?: {
    afterCertificateHeld: boolean
    cleanupStarted: boolean
    changedCertificate: boolean
    readsStartedAfterCleanup: Array<string>
    hydrationSettled: boolean
    cleanupSettled: boolean
    hydrationError?: string
  }
  /** How the armed hydration scope settled after the adapter refused a read. */
  refusal?: AtomicReloadRefusalObservation
  cleanupErrors?: ReadonlyArray<string>
}
export type AtomicReloadRefusalObservation = {
  refused: boolean
  hydration: `fulfilled` | `rejected`
  /** The rejection is the very Error object that the adapter threw. */
  ownError: boolean
  error?: string
}

const atomicReloadFields = {
  route: fc.constantFrom(...atomicReloadRoutes),
  demand: fc.constantFrom(...atomicReloadDemands),
  cut: fc.constantFrom(...atomicReloadCuts),
  peerChange: fc.constantFrom(...atomicReloadPeerChanges),
  base: fc.integer({ min: -100, max: 100 }),
  limit: fc.constantFrom(1 as const, 2 as const),
  offset: fc.constantFrom(0 as const, 1 as const),
  descending: fc.boolean(),
  cursorRank: fc.integer({ min: -1, max: 3 }),
  firstGroup: fc.constantFrom(`a` as const, `b` as const),
}
export const atomicReloadHistoryFor = (
  readModes: ReadonlyArray<AtomicReloadHistory[`readMode`]>,
) =>
  fc.record({ ...atomicReloadFields, readMode: fc.constantFrom(...readModes) })

// The excluded group makes an unconstrained-read-and-publish shortcut wrong.
// Rank changes move window membership as well as row values at each commit.
export function atomicReloadRows(
  history: AtomicReloadHistory,
  revision: 0 | 1 | 2,
): Array<AtomicReloadRow> {
  return [`a`, `b`, `excluded`].flatMap((group) =>
    (history.demand === `cursor` ? [0, 1, 2, 3] : [0, 1, 2]).map((index) => ({
      id: `${group}-${index}`,
      group,
      rank:
        ((history.demand === `cursor` ? [0, 1, 1, 2][index]! : index) +
          revision) %
        3,
      value: history.base + revision,
    })),
  )
}

export function atomicReloadExpected(
  history: AtomicReloadHistory,
  revision: 0 | 1 | 2,
): AtomicReloadSnapshot {
  const all = atomicReloadRows(history, revision)
  const rows = [`a`, `b`].flatMap((group) => {
    const matching = all
      .filter((row) => row.group === group)
      .sort((left, right) =>
        history.descending ? right.rank - left.rank : left.rank - right.rank,
      )
    if (history.demand === `filtered`) return matching
    if (history.demand === `paginated`)
      return matching.slice(history.offset, history.offset + history.limit)
    // Cursor requests retain the complete boundary tie and add a bounded
    // continuation. Compute the two sets from authored numbers, independently
    // of the IR expressions and the adapter's selector.
    return [
      ...matching.filter((row) => row.rank === history.cursorRank),
      ...matching
        .filter((row) =>
          history.descending
            ? row.rank < history.cursorRank
            : row.rank > history.cursorRank,
        )
        .slice(0, history.limit),
    ]
  })
  return {
    rows: rows.sort((left, right) => left.id.localeCompare(right.id)),
    metadata: history.base + revision,
  }
}

export const atomicReloadState = (
  history: Pick<
    AtomicReloadHistory,
    `route` | `demand` | `cut` | `peerChange` | `readMode`
  >,
) =>
  `${history.route}: ${history.demand} reload crosses peer ${history.peerChange} after ${history.readMode === `atomic` ? `atomic` : history.cut}`

// Keep both real legacy seams. An atomic snapshot contributes one additional
// post-read profile, rather than receiving credit for either internal seam.
export const atomicReloadConstructions = atomicReloadReadModes.flatMap(
  (readMode) =>
    atomicReloadRoutes.flatMap((route) =>
      atomicReloadDemands.flatMap((demand) =>
        (readMode === `atomic`
          ? [`metadata` as const]
          : atomicReloadCuts
        ).flatMap((cut) =>
          atomicReloadPeerChanges.map((peerChange) => ({
            readMode,
            name: atomicReloadState({
              route,
              demand,
              cut,
              peerChange,
              readMode,
            }),
            enters: [
              atomicReloadState({ route, demand, cut, peerChange, readMode }),
            ],
            build: (history: AtomicReloadHistory): AtomicReloadHistory => ({
              ...history,
              route,
              demand,
              cut,
              peerChange,
              readMode,
              ...(demand === `cursor` ? { cursorRank: 1 } : {}),
            }),
          })),
        ),
      ),
    ),
)

// Cleanup invalidates the sync run synchronously (glossary, "cleanup start").
// Already admitted reads may finish; no retry may start another adapter read.
// This law is independent of whether the canceled reload could publish rows.
export const atomicReloadRetirementState = (history: AtomicReloadHistory) =>
  `cleanup retires ${atomicReloadState(history)} at its changed after-certificate`

export const atomicReloadRetirementHistoryFor = (refusal: boolean) =>
  fc.record({
    ...atomicReloadFields,
    readMode: fc.constant(`legacy` as const),
    retirement: fc.constant(`cleanup-after-certificate` as const),
    refusesRead: refusal ? fc.boolean() : fc.constant(false),
  })

export const atomicReloadRetirementConstructions = atomicReloadConstructions
  .filter(({ readMode }) => readMode === `legacy`)
  .map((construction) => ({
    name: `cleanup after certificate: ${construction.name}`,
    enters: construction.enters.map(
      (state) => `cleanup retires ${state} at its changed after-certificate`,
    ),
    build: (history: AtomicReloadHistory): AtomicReloadHistory => ({
      ...construction.build(history),
      retirement: `cleanup-after-certificate`,
      refusesRead: false,
    }),
  }))

// An adapter that refuses a read owns the reason. Decision by the maintainer,
// 2026-12-18: a refused adapter read rejects hydration with the adapter's own
// error. The scoped adapter completes its native seam read, then throws one
// Error object. The hydration scope that production awaited must reject with
// that object: a wrapper, a copy with the same message, or a fulfilled scope
// each hides the adapter's reason from whoever handles the failed reload.
// Each route reaches the reload through a different production caller, and
// each seam refuses a different adapter method, so both vary.
export const atomicReloadRefusalMessage = (history: AtomicReloadHistory) =>
  `the adapter refused the ${history.cut} read of a ${history.route} reload`

export const atomicReloadRefusalState = (
  history: Pick<AtomicReloadHistory, `route` | `cut`>,
) =>
  `${history.route}: hydration settles after the adapter refuses its ${history.cut} read`

export const atomicReloadRefusalConstructions = atomicReloadRoutes.flatMap(
  (route) =>
    atomicReloadCuts.map((cut) => ({
      name: atomicReloadRefusalState({ route, cut }),
      enters: [atomicReloadRefusalState({ route, cut })],
      build: (history: AtomicReloadHistory): AtomicReloadHistory => ({
        ...history,
        route,
        cut,
        readMode: `legacy`,
        retirement: `cleanup-after-certificate`,
        refusesRead: true,
      }),
    })),
)

/** The model: the scope rejects with the one Error object the adapter threw. */
export const atomicReloadRefusalExpected = (
  history: AtomicReloadHistory,
): AtomicReloadRefusalObservation => ({
  refused: true,
  hydration: `rejected`,
  ownError: true,
  error: atomicReloadRefusalMessage(history),
})

export function atomicReloadRetirementViolations(
  result: AtomicReloadResult,
  expectedReadStarts = 0,
): Array<string> {
  const retirement = result.retirement
  if (!retirement) return [`missing cleanup-retirement observations`]
  return retirement.readsStartedAfterCleanup.length !== expectedReadStarts
    ? [
        `the ended sync run started adapter reads after cleanup: ${retirement.readsStartedAfterCleanup.join(`, `)}`,
      ]
    : []
}

/**
 * Compare every actual publication and the settled read before later peer
 * notices are delivered. Metadata selects a candidate authored revision; all
 * rows and the subscriber fold must agree with that same whole revision.
 * Checking membership alone, final convergence, or per-row legal values would
 * accept the hybrid this law forbids.
 */
export function atomicReloadViolations(
  history: AtomicReloadHistory,
  result: AtomicReloadResult,
  allowed: ReadonlyArray<AtomicReloadSnapshot> = [1, 2].map((revision) =>
    atomicReloadExpected(history, revision as 1 | 2),
  ),
): Array<string> {
  const failures: Array<string> = []
  if (!result.observations.some(({ checkpoint }) => checkpoint === `settled`))
    failures.push(`missing the settled reload observation`)
  for (const observation of result.observations) {
    const actual = JSON.stringify({
      rows: observation.rows,
      metadata: observation.metadata,
    })
    if (!allowed.some((snapshot) => JSON.stringify(snapshot) === actual))
      failures.push(
        `${observation.checkpoint}: public rows and collection metadata are not one authored durable revision: ${actual}`,
      )
    if (
      JSON.stringify(observation.subscriberRows) !==
      JSON.stringify(observation.rows)
    )
      failures.push(
        `${observation.checkpoint}: subscriber and public rows differ`,
      )
  }
  return failures
}
