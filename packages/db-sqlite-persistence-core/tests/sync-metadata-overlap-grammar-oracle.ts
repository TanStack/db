/**
 * # An explicit metadata write equal to a seed closes it to later seeds
 *
 * This oracle owns the promise that an explicit metadata write equal to a
 * seed's closes the row's metadata to later seeds, checked on this tab's source
 * reads (`metadata.row.get`), its rows and the stored metadata after every
 * step. Each host that registers it names the production code it owns in its
 * own `owns` list.
 *
 * ```ts
 * metadata.row.set(key, m), with m equal to the seed's metadata // → closes row `key`'s metadata to later seeds
 * metadata.row.delete(key), where the seed had no metadata      // → closes it too
 * a later seed of the row                                       // → still updates the row's data
 * ```
 *
 * A hydration seed is older than every source write (D4/D5). Once this tab's
 * source explicitly writes a row's metadata, a later seed is ignored for that
 * metadata, even when the write equals the seed's value or clears metadata
 * the seed never had. The row's data, which no source wrote, still follows
 * the latest seed. Keeping metadata is not writing it, so only the explicit
 * write closes the object (D9/D18).
 *
 * Authority: decisions 4, 5, 9, 18 and 23 in
 * `docs/contributing/oracle-reviews/2026-10-22-sync-metadata-session.md`.
 *
 * ## The history
 *
 * Shared session grammar actions (session receiving grammar RC2,
 * `docs/contributing/designs/session-receiving-grammar/README.md`):
 *
 * 1. A seed supplies row 2, with metadata, or bare for the clearing case.
 * 2. This tab's source writes row 2's metadata equal to what it reads
 *    (`rowSet { unchanged }`), or deletes it.
 * 3. A late seed of row 2 arrives with different data and metadata.
 *
 * The old owner's other schedules are retired, not lost. Its queued schedule
 * withheld peer metadata for an absent row; under decision 23 that write is
 * illegal, and on a present row it is the delayed-notice owner's ordinary
 * variant (RC1). Its peer-equal branch wrote peer metadata for a row only a
 * `DbClient` seed supplied, which storage never holds, so the peer's own
 * source could not write it.
 *
 * ## Observation and limits
 *
 * The shared comparison checks source reads after every action and rows,
 * receipts and storage at settlement. One row, one explicit write, two seeds.
 */
import { fc } from '@fast-check/vitest'
import { oracleProperty } from '../../db/tests/oracle-property'
import { withRealHost } from '../../db/tests/real-host-budget'
import {
  checkSessionRuns,
  completedSessionRuns,
  observeSessionRun,
  sessionRunCalibrations,
} from './sync-metadata-session-runs'
import type { SessionAction } from '../../db/tests/sync-metadata-session-oracle'
import type {
  SessionGrammarPath,
  SessionGrammarRequest,
  SessionGrammarResult,
} from './sync-metadata-session-grammar-host'
import type { RealHostBudget } from '../../db/tests/real-host-budget'

type OverlapProfile = { path: SessionGrammarPath; role: 0 | 1; clear: boolean }

/** The equal-write history as shared grammar actions (steps 1–3 above). */
export function equalOverlapHistory({
  clear,
}: Pick<OverlapProfile, `clear`>): Array<SessionAction> {
  return [
    { type: `seed`, key: 2, bare: clear },
    { type: `begin` },
    clear
      ? { type: `rowDelete`, key: 2 }
      : { type: `rowSet`, key: 2, unchanged: true },
    { type: `commit` },
    { type: `seed`, key: 2 },
  ]
}

const profiles: Array<OverlapProfile> = (
  [`partial`, `full`, `on-demand`] as const
).flatMap((path) =>
  ([0, 1] as const).flatMap((role) =>
    [false, true].map((clear) => ({ path, role, clear })),
  ),
)
const runName = ({ clear, role }: OverlapProfile) =>
  `equal explicit ${clear ? `clear` : `set`} before a late seed; tab ${role} elected`
const stateOf = (profile: OverlapProfile) =>
  `${profile.path}: ${runName(profile)}`

export function registerOverlapGrammar({
  property,
  owns,
  realHost,
  host,
  receive,
}: {
  property: string
  owns: Array<string>
  /** A real-host receiver's budget (`realHostBudget()`): its bases and, at pull-request size, a covering subset of its constructions and calibrations. Absent for the Node owners, which run in full. */
  realHost?: RealHostBudget
  /** The receiving host, for the law's limits. */
  host: string
  receive: (request: SessionGrammarRequest) => Promise<SessionGrammarResult>
}) {
  withRealHost(
    realHost,
    oracleProperty,
  )({
    id: property,
    law: {
      statement: `An explicit source metadata write equal to a seed's, or a clear of metadata the seed lacked, closes the row's metadata to later seeds, while the row's data still follows the latest seed.`,
      authority: `Session decisions 4, 5, 9, 18 and 23, through the shared session grammar and model (session receiving grammar RC2).`,
      limits: `${host}, one seeded row, one explicit write and one late seed, on the partial, full and on-demand paths with both elected roles.`,
    },
    owns,
    histories: {
      // The constructions reuse these same profile objects.
      arbitrary: fc.record({
        profile: fc.noShrink(fc.constantFrom(...profiles)),
      }),
      fixedSeeds: [2220046],
      runs: 4,
      states: profiles.map(stateOf),
      constructed: profiles.map((profile) => ({
        name: stateOf(profile),
        enters: [stateOf(profile)],
        build: () => ({ profile }),
      })),
    },
    resolve: ({ profile }: { profile: OverlapProfile }) => ({
      profile,
      actions: equalOverlapHistory(profile),
    }),
    model: ({ profile, actions }) => [
      { path: profile.path, name: runName(profile), actions: actions.length },
    ],
    driver: ({ profile, actions }, observe) =>
      observeSessionRun(
        observe,
        {
          path: profile.path,
          name: runName(profile),
          actions: actions.length,
        },
        actions,
        () =>
          receive({
            family: `session-grammar`,
            path: profile.path,
            role: profile.role,
            actions,
          }),
      ),
    check: (_plan, observations, owed) => checkSessionRuns(observations, owed),
    reached: (_plan, observations) =>
      completedSessionRuns(observations).map(
        ({ path, name }) => `${path}: ${name}`,
      ),
    calibrations: sessionRunCalibrations().map((calibration) => ({
      ...calibration,
      history: { constructed: stateOf(profiles[0]!) },
    })),
    timeout: 120_000,
  })
}
