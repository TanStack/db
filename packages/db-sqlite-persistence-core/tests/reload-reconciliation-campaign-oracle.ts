/**
 * Reconciliation proves one immutable source transaction, not an entire public
 * prefix. The reload owner's existing known-commit work law forbids rereading
 * an already public complete result. An earlier or later peer write whose
 * notice is held must still reach the source Collection and its live query. These
 * neighbors permit any correct recovery or journal strategy.
 *
 * Startup budgets use the owner's actual preload cuts. Reconciliation's row
 * reads remain a separate observation; moving them outside a startup cut
 * does not grant permission to reread an already known result.
 * Source rows are judged at their applied cut. A query may retain its prior
 * snapshot while its existing replay loads; query rows are judged after that
 * accepted work settles, without issuing new demand to repair the observation.
 */
import fc from 'fast-check'
import { pass, violation } from '../../db/tests/oracle-property'
import {
  expectedReload,
  expectedReloadReconciliationRows,
  reloadAuthoredRows,
  reloadCollectionHistoryArb,
  reloadReconciliationViolations,
  reloadStartupSnapshotCounts,
  reloadViolations,
} from './reload-class-oracle'
import type {
  Observation,
  OraclePropertyOptions,
} from '../../db/tests/oracle-property'
import type {
  CollectionHistory,
  ReloadHistory,
  ReloadObservation,
  ReloadReconciliationObservation,
} from './reload-class-oracle'

const peers = [
  `none`,
  `same-key`,
  `different-key`,
  `earlier-different-key`,
] as const
type Peer = (typeof peers)[number]
export const reloadReconciliationState = (peer: Peer) =>
  peer === `none`
    ? `reconcile a source result already public`
    : peer === `earlier-different-key`
      ? `reconcile an earlier different-key peer prefix with both original notices held`
      : `reconcile with a ${peer} peer write whose notice is held`

// Represent the receiving history directly. The old projection discarded the
// original lifecycle, need, and collection tail, so no inverse could recover
// its tuple. Its parent reload grammar also maps without an unmapper. A fresh
// constructed object therefore failed grammar membership before production.
// Keep exactly the projected legal domain: two fixed source/peer Collections
// and one or two random siblings, plus every prior setup and timing dimension.
const siblings = fc.array(reloadCollectionHistoryArb, {
  minLength: 1,
  maxLength: 2,
})
const isFixedCollection = (value: unknown, kind: CollectionHistory[`kind`]) =>
  value !== null &&
  typeof value === `object` &&
  `kind` in value &&
  value.kind === kind &&
  `schemaChange` in value &&
  value.schemaChange === false &&
  `missing` in value &&
  Array.isArray(value.missing) &&
  value.missing.length === 0
const collections = siblings.map(
  (tail): Array<CollectionHistory> => [
    { kind: `managed`, missing: [], schemaChange: false },
    { kind: `eager`, missing: [], schemaChange: false },
    ...tail,
  ],
  (value: unknown): Array<CollectionHistory> => {
    if (
      !Array.isArray(value) ||
      !isFixedCollection(value[0], `managed`) ||
      !isFixedCollection(value[1], `eager`)
    )
      throw new Error(
        `A reconciliation history needs its fixed managed/eager prefix`,
      )
    const tail: unknown = value.slice(2)
    if (!siblings.canShrinkWithoutContext(tail))
      throw new Error(
        `A reconciliation history needs one or two legal sibling Collections`,
      )
    return tail
  },
)
const arbitrary: fc.Arbitrary<ReloadHistory> = fc.record({
  collections,
  databaseDamage: fc.constantFrom(
    `none` as const,
    `none` as const,
    `migrated-column` as const,
    `database-index` as const,
  ),
  grantTasks: fc.constantFrom(1 as const, 2 as const, 5 as const),
  statementLatency: fc.constantFrom(0 as const, 1 as const),
  need: fc.constant(`none` as const),
  lifecycle: fc.constant(`takeover-with-commit-unanswered` as const),
  reconciliation: fc.record({
    peer: fc.noShrink(fc.constantFrom(...peers)),
    value: fc.integer({ min: -100_000, max: 100_000 }),
  }),
})

const constructions = peers.map((peer) => ({
  name: reloadReconciliationState(peer),
  enters: [reloadReconciliationState(peer)],
  build: (history: ReloadHistory): ReloadHistory => ({
    ...history,
    collections: history.collections.map((collection) => ({ ...collection })),
    reconciliation: { peer, value: history.reconciliation?.value ?? 0 },
  }),
}))

type Result = {
  workFailures: ReadonlyArray<string>
  reconciliation: ReloadReconciliationObservation | undefined
  startupCutCount: number
  startupSnapshots: ReadonlyArray<number>
}
type Model = {
  rows: ReturnType<typeof expectedReloadReconciliationRows>
  startupSnapshots: ReadonlyArray<number | undefined>
}
const resultOf = (trace: ReadonlyArray<Observation>) =>
  trace[0]?.value as Result | undefined

function reached(
  history: ReloadHistory,
  result: Result | undefined,
): Array<string> {
  const actual = result?.reconciliation
  if (
    !actual?.entered ||
    !actual.alreadyApplied ||
    !actual.sourceDurableAtClose ||
    actual.receipt !== `fulfilled` ||
    !result?.startupCutCount
  )
    return []
  const peer = history.reconciliation?.peer ?? `none`
  if (peer !== `none` && (!actual.peerCommitted || !actual.peerNoticeHeld))
    return []
  if (
    peer === `earlier-different-key` &&
    (!actual.peerCommittedBeforeSource ||
      !actual.sourceNoticeHeld ||
      actual.beforeSourceRows.some((row) => row.id === `peer`))
  )
    return []
  return [reloadReconciliationState(peer)]
}

/**
 * Each host runs the same generated histories and judgment. SQL identifiers,
 * claim IDs, timestamps, and legal statement interleavings are incidental.
 * Preserve the full work judgment, authored id/title values, every public
 * error, and reconciliation row-read count in the deterministic observation.
 * The receiver keeps raw query rows; RELOAD_ORACLE_DEBUG prints that diagnostic
 * before projecting away virtual fields, including runtime Collection IDs.
 */
export function reloadReconciliationOptions(
  receive: (history: ReloadHistory) => Promise<ReloadObservation>,
): Omit<
  OraclePropertyOptions<ReloadHistory, Model, ReloadHistory>,
  `id` | `owns`
> {
  return {
    law: {
      statement: `Startup keeps its original work budget; reconciling an already public source result rereads no rows, while an earlier or later peer write reaches both public source and live query even when its direct notice is delayed.`,
      authority: `Reload-class oracle law (e), RFC #1659 accepted source durability, and the README's exact-ID reconciliation/reconciliation-reload contract.`,
      limits: `One managed source, a warm committed row, an unanswered immutable source commit, an optional later same-key/different-key or earlier different-key peer insert, and held original notices. Earlier peer histories finish the initial query read before that peer commits. No earlier same-key peer, reset epoch change, optimism, partial peer update, arbitrary transport failures, or elapsed-time performance claim. The existing owner retains its takeover settlement bound and all setup/order checks.`,
    },
    histories: {
      arbitrary,
      fixedSeeds: [22051],
      runs: 4,
      states: peers.map(reloadReconciliationState),
      constructed: constructions,
    },
    model: (history) => ({
      rows: expectedReloadReconciliationRows(history),
      startupSnapshots: expectedReload(history).collections.map(
        ({ snapshots }) => snapshots,
      ),
    }),
    driver: async (history, observe) => {
      const actual = await receive(history)
      if (process.env.RELOAD_ORACLE_DEBUG)
        console.log(
          JSON.stringify({ history, reconciliation: actual.reconciliation }),
        )
      observe(`reconciled source`, {
        // This evaluates every original work law. The separate public/source
        // comparison below evaluates the reconciliation law on the same run.
        workFailures: reloadViolations(
          history,
          actual,
          expectedReload(history, actual),
          false,
        ),
        startupCutCount: actual.startupCuts.length,
        startupSnapshots: reloadStartupSnapshotCounts(actual),
        reconciliation: actual.reconciliation && {
          ...actual.reconciliation,
          // The source-only cut can legally precede or follow replay
          // completion. Retain its raw rows/loading statuses in receiver debug
          // output, outside the deterministic settled-result projection.
          queryAtSourceCut: undefined,
          queryRows: reloadAuthoredRows(actual.reconciliation.queryRows),
          rowReads: actual.reconciliation.rowReads.map(() => ({
            sql: `row read`,
            params: [],
          })),
        },
      } satisfies Result)
    },
    reached: (history, trace) => reached(history, resultOf(trace)),
    check: (history, trace, expected) => {
      const result = resultOf(trace)
      if (!result)
        return violation(
          `reconciled source`,
          `missing observations`,
          `reconciliation observation`,
        )
      const failures = [
        ...reloadReconciliationViolations(history, result),
        ...result.workFailures,
      ]
      if (
        JSON.stringify(result.startupSnapshots) !==
        JSON.stringify(expected.startupSnapshots)
      )
        failures.push(
          `startup snapshot budget changed: ${JSON.stringify(result.startupSnapshots)}`,
        )
      // The independent model's authored result is also compared directly.
      // Sorting accepts any keyed Collection iteration order.
      const rows = result.reconciliation?.rows
      if (
        rows &&
        JSON.stringify([...rows].sort((a, b) => a.id.localeCompare(b.id))) !==
          JSON.stringify(expected.rows)
      )
        failures.push(
          `the public source does not refine its authored source history`,
        )
      if (failures.length)
        return violation(
          `reconciled source`,
          failures.join(`; `),
          `reconciliation result and work`,
        )
      const state = reloadReconciliationState(
        history.reconciliation?.peer ?? `none`,
      )
      if (!reached(history, result).includes(state))
        return violation(
          `generated reconciliation reach`,
          `missing ${state}`,
          `reconciliation reach`,
        )
      return pass
    },
    calibrations: [
      {
        name: `startup cannot hide an additional snapshot inside its acknowledged cut`,
        history: { constructed: reloadReconciliationState(`none`) },
        law: `reconciliation result and work`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) => {
            const result = entry.value as Result
            return {
              ...entry,
              value: {
                ...result,
                startupSnapshots: result.startupSnapshots.map((count, index) =>
                  index === 0 ? count + 1 : count,
                ),
              },
            }
          }),
      },
      ...peers.map((peer) => ({
        name: `a generated reconciliation cannot omit ${peer}`,
        history: { constructed: reloadReconciliationState(peer) },
        law: `reconciliation reach`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) => ({
            ...entry,
            value: { ...(entry.value as Result), startupCutCount: 0 },
          })),
      })),
      {
        name: `known source rows are reread after startup`,
        history: { constructed: reloadReconciliationState(`none`) },
        law: `reconciliation result and work`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) => {
            const result = entry.value as Result
            return {
              ...entry,
              value: {
                ...result,
                reconciliation: result.reconciliation && {
                  ...result.reconciliation,
                  rowReads: [
                    ...result.reconciliation.rowReads,
                    { sql: `row read`, params: [] },
                  ],
                },
              },
            }
          }),
      },
      ...([`same-key`, `different-key`, `earlier-different-key`] as const).map(
        (peer) => ({
          name:
            peer === `earlier-different-key`
              ? `an own transaction at the head cannot hide an earlier different-key peer result`
              : `an exact transaction ID cannot hide a ${peer} peer result`,
          history: { constructed: reloadReconciliationState(peer) },
          law: `reconciliation result and work`,
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.map((entry) => {
              const result = entry.value as Result
              // Preserve apparent own-source success but omit the peer's write,
              // whether it belongs before or after that immutable transaction.
              const staleRows = (result.reconciliation?.rows ?? [])
                .filter((row) => peer === `same-key` || row.id !== `peer`)
                .map((row) =>
                  peer === `same-key` && row.id === `source`
                    ? { ...row, title: row.title.replace(/^peer-/, `source-`) }
                    : row,
                )
              return {
                ...entry,
                value: {
                  ...result,
                  reconciliation: result.reconciliation && {
                    ...result.reconciliation,
                    rows: staleRows,
                    queryRows: staleRows,
                  },
                },
              }
            }),
        }),
      ),
      ...([`peerCommittedBeforeSource`, `sourceNoticeHeld`] as const).map(
        (premise) => ({
          name: `the earlier-prefix construction requires ${premise}`,
          history: {
            constructed: reloadReconciliationState(`earlier-different-key`),
          },
          law: `reconciliation result and work`,
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.map((entry) => {
              const result = entry.value as Result
              return {
                ...entry,
                value: {
                  ...result,
                  reconciliation: result.reconciliation && {
                    ...result.reconciliation,
                    [premise]: false,
                  },
                },
              }
            }),
        }),
      ),
      {
        name: `an already public earlier peer does not witness a missing prefix`,
        history: {
          constructed: reloadReconciliationState(`earlier-different-key`),
        },
        law: `reconciliation result and work`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) => {
            const result = entry.value as Result
            return {
              ...entry,
              value: {
                ...result,
                reconciliation: result.reconciliation && {
                  ...result.reconciliation,
                  beforeSourceRows: result.reconciliation.durableRows,
                },
              },
            }
          }),
      },
      {
        name: `a completed query replay cannot retain a missing earlier peer`,
        history: {
          constructed: reloadReconciliationState(`earlier-different-key`),
        },
        law: `reconciliation result and work`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) => {
            const result = entry.value as Result
            return {
              ...entry,
              value: {
                ...result,
                reconciliation: result.reconciliation && {
                  ...result.reconciliation,
                  queryRows: result.reconciliation.queryRows.filter(
                    (row) => row.id !== `peer`,
                  ),
                },
              },
            }
          }),
      },
      {
        name: `a reconciled source row cannot keep its written shape`,
        history: { constructed: reloadReconciliationState(`none`) },
        law: `reconciliation result and work`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) => {
            const result = entry.value as Result
            return {
              ...entry,
              value: {
                ...result,
                reconciliation: result.reconciliation && {
                  ...result.reconciliation,
                  sourceRowPlain: false,
                },
              },
            }
          }),
      },
      ...(
        [
          { field: `queryIsLoadingSubset`, value: true },
          { field: `queryReplaysSettled`, value: false },
          { field: `queryReplaysFulfilled`, value: false },
        ] as const
      ).map(({ field, value }) => ({
        name: `correct rows do not waive the settled query boundary: ${field}`,
        history: {
          constructed: reloadReconciliationState(`earlier-different-key`),
        },
        law: `reconciliation result and work`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) => {
            const result = entry.value as Result
            return {
              ...entry,
              value: {
                ...result,
                reconciliation: result.reconciliation && {
                  ...result.reconciliation,
                  [field]: value,
                },
              },
            }
          }),
      })),
      {
        name: `a live query cannot change an authored value while its source is correct`,
        history: { constructed: reloadReconciliationState(`same-key`) },
        law: `reconciliation result and work`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) => {
            const result = entry.value as Result
            return {
              ...entry,
              value: {
                ...result,
                reconciliation: result.reconciliation && {
                  ...result.reconciliation,
                  queryRows: result.reconciliation.queryRows.map((row) => ({
                    ...row,
                    title: `${row.title}-wrong`,
                  })),
                },
              },
            }
          }),
      },
    ],
    timeout: 120_000,
  }
}
