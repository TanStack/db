/**
 * # A later write learned only from the journal governs an older notice
 *
 * This oracle owns the promise that a later write learned only from the journal
 * governs an older withheld notice and later seeds, checked on this tab's
 * source reads (`metadata.row.get`), its rows and the stored metadata after
 * every step. Each host that registers it names the production code it owns in
 * its own `owns` list.
 *
 * ```ts
 * peer metadata M withheld; a later write N reaches this tab only through the journal // → N governs M and later seeds, also when N equals what this tab reads or clears it
 * M's late notice                                                                     // → does not author M again after N
 * ```
 *
 * A peer writes metadata M on row 1, and its notice is withheld. The peer
 * then writes N on row 1, and N's notice is lost. This tab learns N only
 * from the retained journal, when a later delivered notice exposes the gap.
 * N is a named source write after M (D6/D11), so it governs M and any later
 * seed (D5), even when N equals the metadata this tab already reads or
 * clears it. M's late notice reveals M at its original position, before N;
 * it does not author M again after N.
 *
 * Authority: decisions 5, 6, 11 and 23 in
 * `docs/contributing/oracle-reviews/2026-10-22-sync-metadata-session.md`.
 *
 * ## The history
 *
 * Shared session grammar actions (session receiving grammar RC3,
 * `docs/contributing/designs/session-receiving-grammar/README.md`):
 *
 * 1. This tab seeds row 1, `repeats` times.
 * 2. `peerTx M`: metadata on row 1, notice withheld.
 * 3. `peerTx N`: row 1's metadata equal to what this tab reads
 *    (`sourceValue`), or a clear; notice lost.
 * 4. `peerTx E`: a delivered write of row 2. Its notice exposes the gap, so
 *    this tab pulls the retained journal and learns N by name. Decision 23
 *    retargets E: the old owner wrote metadata for an absent row 2.
 * 5. A later seed of row 1.
 * 6. `deliver M`.
 * 7. `peerTx fresh`: new metadata on row 1, delivered.
 *
 * Reach requires the actual named journal: every completed run must report a
 * named-journal recovery that names N. A host that reloads instead takes an
 * admissible alternative that does not exercise this law, and fails reach.
 *
 * ## Observation and limits
 *
 * The shared comparison checks source reads after every action, durable
 * metadata after each unheld action, and rows, receipts and the other tab's
 * replica at settlement. One withheld and one lost notice, two keys.
 */
import { fc } from '@fast-check/vitest'
import { oracleProperty, violation } from '../../db/tests/oracle-property'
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

type JournalProfile = {
  path: SessionGrammarPath
  role: 0 | 1
  n: `equal` | `clear`
}

/** The journal-only history as shared grammar actions (steps 1–7 above). */
export function journalOnlyHistory(
  { n }: Pick<JournalProfile, `n`>,
  repeats: number,
): Array<SessionAction> {
  return [
    ...Array.from({ length: repeats }, (): SessionAction => ({
      type: `seed`,
      key: 1,
    })),
    {
      type: `peerTx`,
      id: `M`,
      effects: [{ op: `metadata`, key: 1 }],
      delivery: `withhold`,
    },
    {
      type: `peerTx`,
      id: `N`,
      effects: [
        n === `clear`
          ? { op: `metadata-delete`, key: 1 }
          : { op: `metadata`, key: 1, sourceValue: true },
      ],
      delivery: `lose`,
    },
    {
      type: `peerTx`,
      id: `E`,
      effects: [{ op: `row`, key: 2 }],
      delivery: `deliver`,
    },
    { type: `seed`, key: 1 },
    { type: `deliver`, id: `M` },
    {
      type: `peerTx`,
      id: `fresh`,
      effects: [{ op: `metadata`, key: 1 }],
      delivery: `deliver`,
    },
  ]
}

const profiles: Array<JournalProfile> = (
  [`partial`, `full`, `on-demand`] as const
).flatMap((path) =>
  ([0, 1] as const).flatMap((role) =>
    ([`equal`, `clear`] as const).map((n) => ({ path, role, n })),
  ),
)
const runName = ({ n, role }: JournalProfile) =>
  `journal-only ${n} N after withheld M; tab ${role} elected`
const stateOf = (profile: JournalProfile) =>
  `${profile.path}: ${runName(profile)}`
const journalNamedN = `the retained journal named N`

export function registerJournalOnlyGrammar({
  property,
  owns,
  host,
  receive,
}: {
  property: string
  owns: Array<string>
  /** The receiving host, for the law's limits. */
  host: string
  receive: (request: SessionGrammarRequest) => Promise<SessionGrammarResult>
}) {
  oracleProperty({
    id: property,
    law: {
      statement: `A named later write that this tab learns only from the retained journal governs an older withheld notice and a later seed, including when it equals the metadata this tab reads or clears it; the older notice's late delivery does not author it again after the later write.`,
      authority: `Session decisions 5, 6, 11 and 23, through the shared session grammar and model (session receiving grammar RC3).`,
      limits: `${host}, two keys, one withheld and one lost notice, a retained journal, on the partial, full and on-demand paths with both elected roles.`,
    },
    owns,
    histories: {
      // The constructions reuse these same profile objects.
      arbitrary: fc.record({
        profile: fc.noShrink(fc.constantFrom(...profiles)),
        repeats: fc.integer({ min: 1, max: 3 }),
      }),
      fixedSeeds: [2220047],
      runs: 6,
      states: profiles.map(stateOf),
      constructed: profiles.map((profile) => ({
        name: stateOf(profile),
        enters: [stateOf(profile)],
        build: (input: { profile: JournalProfile; repeats: number }) => ({
          ...input,
          profile,
        }),
      })),
    },
    resolve: ({
      profile,
      repeats,
    }: {
      profile: JournalProfile
      repeats: number
    }) => ({
      profile,
      actions: journalOnlyHistory(profile, repeats),
    }),
    model: ({ profile, actions }) => [
      { path: profile.path, name: runName(profile), actions: actions.length },
    ],
    driver: ({ profile, actions }, observe) =>
      observeSessionRun(
        observe,
        { path: profile.path, name: runName(profile), actions: actions.length },
        actions,
        () =>
          receive({
            family: `session-grammar`,
            path: profile.path,
            role: profile.role,
            // A retained journal: the gap recovery can name N.
            reloadThreshold: 8,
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
    calibrations: [
      ...sessionRunCalibrations().map((calibration) => ({
        ...calibration,
        history: { constructed: stateOf(profiles[0]!) },
      })),
      {
        name: `a run lacks the named journal`,
        law: journalNamedN,
        history: { constructed: stateOf(profiles[0]!) },
        corrupt: (
          trace: ReadonlyArray<{ checkpoint: string; value: unknown }>,
        ) =>
          trace.map((entry) =>
            entry.checkpoint === `run`
              ? { ...entry, value: { ...(entry.value as object), facts: [] } }
              : entry,
          ),
      },
    ],
    timeout: 120_000,
  })
}
