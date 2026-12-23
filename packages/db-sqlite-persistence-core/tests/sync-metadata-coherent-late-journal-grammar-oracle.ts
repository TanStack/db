/**
 * # A late named journal applies a later write at its own position
 *
 * This oracle owns the promise that a write learned only from the retained
 * journal applies at its original position, checked on this tab's source reads
 * (`metadata.row.get`), its rows and the stored metadata after every step. Each
 * host that registers it names the production code it owns in its own `owns`
 * list.
 *
 * ```ts
 * a coherent read finds peer write M in storage                                          // → infers M; M's late notice keeps it
 * a later peer write N loses its notice, and a later delivered write exposes the journal // → N applies at its original position after M, also a named clear or a write equal to what this tab reads
 * an older peer write O between M and N, delivered after the journal                     // → cannot undo N
 * ```
 *
 * A coherent unknown read R happens to read storage after M, so it infers M
 * (D15). M's withheld notice then completes, and M stays. A later peer write
 * N on the same row loses its notice; this tab learns N only from the
 * retained journal, which a later delivered write E exposes. N then applies
 * at its original position, after M, including a named metadata clear and a
 * write equal to what this tab reads. Cuts before N keep M. An older peer
 * write O between M and N, whose notice is withheld until after the journal,
 * also sits at its original position: its late notice cannot undo N. A
 * receiver that read the journal as an unnamed storage observation would
 * find nothing changed by an equal N, and O's late notice would then win.
 *
 * Authority: decisions 6, 11, 15 and 23 in
 * `docs/contributing/oracle-reviews/2026-10-22-sync-metadata-session.md`.
 *
 * ## The history
 *
 * Shared session grammar actions (session receiving grammar RC6 with a
 * named-journal tail, `docs/contributing/designs/session-receiving-grammar/README.md`):
 *
 * 1. This tab writes row 1's and row 2's metadata over source-backed rows.
 * 2. A recovery hold at the response phase; lost writes of row 1, one more
 *    than the small journal's threshold, and a delivered write restoring
 *    it start the recovery, a reload.
 * 3. `peerTx M`: metadata on row 2, withheld. Release: R reads storage.
 * 4. `deliver M`.
 * 5. With `older`, `peerTx O`: metadata on row 2, withheld.
 * 6. `peerTx N`: a set, a clear, or a write of the value this tab reads
 *    (`equal`) on row 2's metadata, lost.
 * 7. `peerTx E`: metadata on row 1, delivered; it exposes the gap, and the
 *    retained journal names N.
 * 8. With `older`, `deliver O`.
 *
 * Reach requires a named-journal recovery that names N.
 *
 * ## Observation and limits
 *
 * The shared comparison checks source reads after every action, durable
 * metadata after each unheld action, and rows, receipts and the other tab's
 * replica at settlement. One held response, at most two withheld and one
 * lost write.
 */
import { fc } from '@fast-check/vitest'
import { oracleProperty, violation } from '../../db/tests/oracle-property'
import { withRealHost } from '../../db/tests/real-host-budget'
import {
  checkSessionRuns,
  completedSessionRuns,
  observeSessionRun,
  sessionRunCalibrations,
} from './sync-metadata-session-runs'
import type {
  PeerEffect,
  SessionAction,
} from '../../db/tests/sync-metadata-session-oracle'
import type {
  SessionGrammarPath,
  SessionGrammarRequest,
  SessionGrammarResult,
} from './sync-metadata-session-grammar-host'
import type { RealHostBudget } from '../../db/tests/real-host-budget'

type LateProfile = {
  path: SessionGrammarPath
  role: 0 | 1
  n: `set` | `clear` | `equal`
  older: boolean
}

const peerTx = (
  id: string,
  effects: Array<PeerEffect>,
  delivery: `deliver` | `withhold` | `lose`,
): SessionAction => ({ type: `peerTx`, id, effects, delivery })

/**
 * The retained journal answers a gap with at most this many replayed
 * changes. The late gap replays N and E, and O too when present.
 */
const journalThreshold = ({ older }: Pick<LateProfile, `older`>) =>
  older ? 3 : 2

/** The late-journal history as shared grammar actions (steps 1–8 above). */
export function lateJournalHistory(
  { n, older }: Pick<LateProfile, `n` | `older`>,
  repeats: number,
): Array<SessionAction> {
  return [
    { type: `begin` },
    { type: `rowSet`, key: 1 },
    ...Array.from({ length: repeats }, (): SessionAction => ({
      type: `upsert`,
      key: 2,
      metadata: false,
    })),
    { type: `rowSet`, key: 2 },
    { type: `commit` },
    { type: `hold`, recovery: `response` },
    // With the restoring write, these exceed the small journal's threshold,
    // so the gap's recovery is a reload, which the response hold keeps.
    ...Array.from({ length: journalThreshold({ older }) }, (_, index) =>
      peerTx(`gap ${index}`, [{ op: `metadata`, key: 1 }], `lose`),
    ),
    peerTx(
      `trigger`,
      [{ op: `metadata`, key: 1, restores: `gap 0` }],
      `deliver`,
    ),
    peerTx(`M`, [{ op: `metadata`, key: 2 }], `withhold`),
    { type: `release` },
    { type: `deliver`, id: `M` },
    ...(older ? [peerTx(`O`, [{ op: `metadata`, key: 2 }], `withhold`)] : []),
    peerTx(
      `N`,
      [
        n === `clear`
          ? { op: `metadata-delete`, key: 2 }
          : n === `equal`
            ? { op: `metadata`, key: 2, sourceValue: true }
            : { op: `metadata`, key: 2 },
      ],
      `lose`,
    ),
    peerTx(`E`, [{ op: `metadata`, key: 1 }], `deliver`),
    ...(older ? ([{ type: `deliver`, id: `O` }] as Array<SessionAction>) : []),
  ]
}

const profiles: Array<LateProfile> = (
  [`partial`, `full`, `on-demand`] as const
).flatMap((path) =>
  ([0, 1] as const).flatMap((role) =>
    ([`set`, `clear`, `equal`] as const).flatMap((n) =>
      [false, true].map((older) => ({ path, role, n, older })),
    ),
  ),
)
const runName = ({ n, older, role }: LateProfile) =>
  `coherent read of M, then a late journal ${n} N${older ? ` after a withheld older O` : ``}; tab ${role} elected`
const stateOf = (profile: LateProfile) => `${profile.path}: ${runName(profile)}`
const journalNamedN = `the retained journal named N`

export function registerLateJournalGrammar({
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
      statement: `A coherent read that reads M infers M, and M's late notice keeps it; a later write learned only from the retained journal applies at its original position after M, including a named clear or an equal write, while earlier cuts keep M, and an older withheld write revealed afterwards cannot undo it.`,
      authority: `Session decisions 6, 11, 15 and 23, through the shared session grammar and model (session receiving grammar RC6).`,
      limits: `${host}, one held response, at most two withheld writes and one lost write, a small retained journal, on the partial, full and on-demand paths with both elected roles.`,
    },
    owns,
    histories: {
      // The constructions reuse these same profile objects.
      arbitrary: fc.record({
        profile: fc.noShrink(fc.constantFrom(...profiles)),
        repeats: fc.integer({ min: 1, max: 3 }),
      }),
      fixedSeeds: [2220050],
      runs: 6,
      states: profiles.map(stateOf),
      constructed: profiles.map((profile) => ({
        name: stateOf(profile),
        enters: [stateOf(profile)],
        build: (input: { profile: LateProfile; repeats: number }) => ({
          ...input,
          profile,
        }),
      })),
    },
    resolve: ({
      profile,
      repeats,
    }: {
      profile: LateProfile
      repeats: number
    }) => ({
      profile,
      actions: lateJournalHistory(profile, repeats),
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
            // A small retained journal: the late gap can name N.
            reloadThreshold: journalThreshold(profile),
            actions,
          }),
        (result) =>
          result.recoveryInputs.some(
            (input) =>
              input.type === `named-journal` && input.peerTxIds?.includes(`N`),
          )
            ? [journalNamedN]
            : [],
      ),
    check: (_plan, observations, owed) => {
      const verdict = checkSessionRuns(observations, owed)
      if (verdict.kind === `violation`) return verdict
      for (const run of completedSessionRuns(observations))
        if (!run.facts?.includes(journalNamedN))
          return violation(`run`, run.name, journalNamedN)
      return verdict
    },
    reached: (_plan, observations) =>
      completedSessionRuns(observations).flatMap(({ path, name, facts }) =>
        facts?.includes(journalNamedN) ? [`${path}: ${name}`] : [],
      ),
    calibrations: sessionRunCalibrations().map((calibration) => ({
      ...calibration,
      history: { constructed: stateOf(profiles[0]!) },
    })),
    timeout: 120_000,
  })
}
