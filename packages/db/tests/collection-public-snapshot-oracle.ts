import { fc } from '@fast-check/vitest'
import { expect } from 'vitest'

/**
 * Raw Collection reads and a full-state raw subscriber reflect each applied
 * source transaction, even while replay acquisitions are held or failed.
 * Authority: maintainer decision in this task, 2026-10-30: raw subscribers see
 * raw commits; a live query supplies a higher-level coherent result.
 * Accepted source writes do not retract when a load later rejects.
 *
 * The prior draft withheld source rows until replay success. That expectation
 * is superseded; its RED evidence remains in review-evidence/collection-publication.
 * Live-query full-result retention is unchanged and outside this raw model.
 *
 * A PublicSnapshotCommit contains fixture-authored end-of-transaction row
 * effects. It abstracts a source transaction's writes, not a production buffer.
 * The applied prefix must come from a named application boundary: a core
 * applied receipt, or callback-time publication of that authored transaction.
 * A wrapper may expose a later durability receipt; its driver names that
 * difference. Reads never choose which commits enter the expected prefix.
 * held/failed/complete label acquisition cuts, not visibility states. Cleanup,
 * optimistic overlays and event ordering within one key remain outside this
 * bounded relation.
 */
export type PublicSnapshotRow = { id: `a` | `b` | `c` | `d`; value: number }
export type PublicSnapshotHistory = {
  initial: ReadonlyArray<PublicSnapshotRow>
  replacement: ReadonlyArray<PublicSnapshotRow>
  outcome: `resolve` | `reject`
}
export type PublicSnapshotPhase = `initial` | `held` | `failed` | `complete`

const sortedRows = (rows: ReadonlyArray<PublicSnapshotRow>) =>
  rows
    .map(({ id, value }) => ({ id, value }))
    .sort((left, right) => left.id.localeCompare(right.id))

export type AppliedSourceTransaction<TRow, TKey extends string | number> = {
  truncate?: boolean
  rows: ReadonlyArray<TRow>
  deleted?: ReadonlyArray<TKey>
}
export type PublicSnapshotCommit = AppliedSourceTransaction<
  PublicSnapshotRow,
  PublicSnapshotRow[`id`]
>

/** The same raw law serves receiving rows with other authored fields. This
 * reducer retains whole row values and takes only fixture-authored transactions;
 * acquisition success and failure never choose or retract an applied prefix.
 * Each flat record is copied so production cannot change the expected value.
 */
export function foldAppliedSourceTransactions<
  TRow extends object,
  TKey extends string | number,
>(
  initial: ReadonlyArray<TRow>,
  appliedCommits: ReadonlyArray<AppliedSourceTransaction<TRow, TKey>>,
  keyOf: (row: TRow) => TKey,
): Array<TRow> {
  const rows = new Map(initial.map((row) => [keyOf(row), { ...row }]))
  for (const commit of appliedCommits) {
    if (commit.truncate) rows.clear()
    for (const key of commit.deleted ?? []) rows.delete(key)
    for (const row of commit.rows) rows.set(keyOf(row), { ...row })
  }
  return [...rows.values()]
}

// Load success or failure is absent from this reducer: neither retracts an
// applied source write. The model is a plain keyed fold of authored facts.
export function expectedPublicSnapshot(
  history: PublicSnapshotHistory,
  appliedCommits: ReadonlyArray<PublicSnapshotCommit>,
): Array<PublicSnapshotRow> {
  return sortedRows(
    foldAppliedSourceTransactions(
      history.initial,
      appliedCommits,
      (row) => row.id,
    ),
  )
}

export type PublicSnapshotObservation = {
  appliedCommits: ReadonlyArray<PublicSnapshotCommit>
  reads: Record<string, ReadonlyArray<PublicSnapshotRow>>
  foldedRows: ReadonlyArray<PublicSnapshotRow>
  keyedReads?: Record<
    string,
    ReadonlyArray<readonly [string | number, PublicSnapshotRow]>
  >
  keys?: Record<string, ReadonlyArray<PublicSnapshotRow[`id`]>>
  sizes?: Record<string, number>
}

/** One judgment is shared by core and receiving adapters. No recorder filters
 * an observation against expected membership: extra, missing and stale rows
 * must remain representable. Distinct-key iteration order is outside this law.
 */
export function checkPublicSnapshotObservation(
  history: PublicSnapshotHistory,
  phase: PublicSnapshotPhase,
  observation: PublicSnapshotObservation,
): void {
  if (!Object.hasOwn(observation, `appliedCommits`))
    throw new Error(
      `Public snapshot comparison requires an authored applied prefix`,
    )
  const expected = expectedPublicSnapshot(history, observation.appliedCommits)
  if (Object.keys(observation.reads).length === 0)
    throw new Error(`Public snapshot comparison requires a direct-read path`)
  if (!Object.hasOwn(observation, `foldedRows`))
    throw new Error(
      `Public snapshot comparison requires a full-state subscriber fold`,
    )
  for (const [path, rows] of Object.entries(observation.reads))
    expect(
      sortedRows(rows),
      `${phase}: public snapshot through ${path}`,
    ).toEqual(expected)
  expect(
    sortedRows(observation.foldedRows),
    `${phase}: full-state subscriber fold`,
  ).toEqual(expected)
  for (const [path, entries] of Object.entries(observation.keyedReads ?? {}))
    expect(
      entries
        .map(([key, { id, value }]) => [key, { id, value }] as const)
        .sort(([left], [right]) => String(left).localeCompare(String(right))),
      `${phase}: public key and row through ${path}`,
    ).toEqual(expected.map((row) => [row.id, row]))
  for (const [path, keys] of Object.entries(observation.keys ?? {}))
    expect([...keys].sort(), `${phase}: public keys through ${path}`).toEqual(
      expected.map(({ id }) => id),
    )
  for (const [path, size] of Object.entries(observation.sizes ?? {}))
    expect(size, `${phase}: public size through ${path}`).toBe(expected.length)
}

/** Membership and values vary independently of the two-demand schedule. Empty
 * baselines cover the original retained-empty report. Empty replacements must
 * delete old public rows. Same, overlapping and disjoint key sets distinguish
 * retained values from insert/delete behavior. Equal values retain the case
 * where an equal follow-up must not hide a missed earlier publication.
 * Removing any dimension loses that named distinction. Duplicate keys within
 * one row list and uncommitted source writes are outside this legal grammar.
 */
// Force a changed row in Query's left scope while retaining every other
// generated row, key, and outcome. The original arbitrary also explores
// empty and unchanged transactions as neighboring controls.
export function distinguishingPublicSnapshotHistory(
  history: PublicSnapshotHistory,
): PublicSnapshotHistory {
  const id = `a`
  const value = history.initial.find((row) => row.id === id)?.value ?? 0
  return {
    ...history,
    initial: [{ id, value }, ...history.initial.filter((row) => row.id !== id)],
    replacement: [
      { id, value: value === 40 ? 39 : value + 1 },
      ...history.replacement.filter((row) => row.id !== id),
    ],
  }
}

const rowArbitrary = fc.record({
  id: fc.constantFrom<PublicSnapshotRow[`id`]>(`a`, `b`, `c`, `d`),
  value: fc.integer({ min: -20, max: 40 }),
})
const rowsArbitrary = fc.uniqueArray(rowArbitrary, {
  maxLength: 4,
  selector: ({ id }) => id,
})
const outcomeArbitrary = fc.constantFrom<PublicSnapshotHistory[`outcome`]>(
  `resolve`,
  `reject`,
)

// The product supports retained literal histories and lets the runner shrink
// their values and membership. The second branch keeps equal replacement
// rows common during random runs, including a completely empty snapshot.
export const publicSnapshotHistoryArbitrary: fc.Arbitrary<PublicSnapshotHistory> =
  fc.oneof(
    fc.record({
      initial: rowsArbitrary,
      replacement: rowsArbitrary,
      outcome: outcomeArbitrary,
    }),
    fc.tuple(rowsArbitrary, outcomeArbitrary).map(
      ([initial, outcome]) => ({ initial, replacement: initial, outcome }),
      (history) => {
        if (
          typeof history !== `object` ||
          history === null ||
          !(`initial` in history) ||
          !(`replacement` in history) ||
          !(`outcome` in history) ||
          history.initial !== history.replacement
        )
          throw new Error(`Unequal raw publication history`)
        return [history.initial, history.outcome] as [
          Array<PublicSnapshotRow>,
          PublicSnapshotHistory[`outcome`],
        ]
      },
    ),
  )

// Fixed witnesses replay the same judgment as generated and receiving paths.
export const publicSnapshotHistoryExamples: ReadonlyArray<PublicSnapshotHistory> =
  [
    ...([`resolve`, `reject`] as const).flatMap((outcome) => [
      { initial: [], replacement: [{ id: `a` as const, value: 1 }], outcome },
      { initial: [{ id: `a` as const, value: 0 }], replacement: [], outcome },
      {
        initial: [{ id: `a` as const, value: 0 }],
        replacement: [{ id: `a` as const, value: 0 }],
        outcome,
      },
      {
        initial: [
          { id: `a` as const, value: 0 },
          { id: `b` as const, value: 1 },
          { id: `c` as const, value: 2 },
        ],
        replacement: [
          { id: `a` as const, value: 3 },
          { id: `d` as const, value: 5 },
        ],
        outcome,
      },
    ]),
  ]

/** A successful acquisition owes every transaction establishing its result.
 * The driver supplies application evidence, never a promise that the checker
 * awaits after success. Held/failed cuts still use the prefix-only judgment.
 */
export function checkCompletePublicSnapshotObservation(
  history: PublicSnapshotHistory,
  observation: PublicSnapshotObservation,
  establishingTransactionsApplied: boolean,
): void {
  expect(
    establishingTransactionsApplied,
    `successful replay's establishing transactions already applied`,
  ).toBe(true)
  checkPublicSnapshotObservation(history, `complete`, observation)
}

/** Both Query scopes must have a changed result in the settlement witness.
 * Keep generated extra rows and values; only a/b receive the required change.
 */
export function distinguishingQueryPublicSnapshotHistory(
  history: PublicSnapshotHistory,
): PublicSnapshotHistory {
  let result = distinguishingPublicSnapshotHistory(history)
  const id = `b`
  const value = result.initial.find((row) => row.id === id)?.value ?? 0
  result = {
    ...result,
    initial: [...result.initial.filter((row) => row.id !== id), { id, value }],
    replacement: [
      ...result.replacement.filter((row) => row.id !== id),
      { id, value: value === 40 ? 39 : value + 1 },
    ],
  }
  return result
}
