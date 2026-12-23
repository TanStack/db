/**
 * # A source-progress guard changes admission, not metadata's commit order
 *
 * This oracle owns the promise that a source-progress guard changes admission,
 * not metadata's commit order, checked on this tab's source reads
 * (`metadata.row.get`), its rows and the stored metadata after every step. Each
 * host that registers it names the production code it owns in its own `owns`
 * list.
 *
 * ```ts
 * peer metadata M withheld; this tab's guarded write N is accepted // → N supersedes M on the same object, or on every object when N truncates
 * the guarded write N is refused                                   // → writes nothing; a later seed and then M decide the row
 * ```
 *
 * A peer's metadata write M on row 2 is withheld. This tab then commits N
 * through the host's source-progress guard while the commit's durable reply
 * is held. An accepted N supersedes M on the same object, or on every object
 * when N truncates, and an unrelated N leaves M; M's late notice reveals it
 * at its original position, before N (D6/D11). A refused N writes nothing: a
 * later seed supplies the metadata no source wrote, then M's notice supplies
 * its source write (D5). An optional lost peer commit before M makes N's
 * requested position older than M while its committed position is newer.
 *
 * Authority: decisions 5, 6, 11, 21 and 23 in
 * `docs/contributing/oracle-reviews/2026-10-22-sync-metadata-session.md`.
 * Decision 23 retargets M: the old owner withheld metadata for an absent row
 * 2, so this tab now writes row 2 first.
 *
 * ## The history
 *
 * Shared session grammar actions (session receiving grammar RC5,
 * `docs/contributing/designs/session-receiving-grammar/README.md`):
 *
 * 1. `begin upsert(2) commit`; optionally `peerTx before`, a lost metadata
 *    write of row 1.
 * 2. `peerTx M`: metadata on row 2, withheld.
 * 3. `begin collectionSet(cursor)`, then a truncate or `rowSet` of row 2
 *    (same) or row 1 (other), `repeats` times.
 * 4. `hold reply`, then `commit { guard }`.
 * 5. Accepted: `deliver M`, then `release`. Refused: `release`, a seed of
 *    row 2, then `deliver M`.
 *
 * ## Observation and limits
 *
 * The shared comparison checks source reads and receipts after every action,
 * so it sees the pending receipt while the reply is held and the rejected
 * receipt of a refusal; durable metadata after each unheld action; rows and
 * storage at settlement. The eager partial path only; Electron has no
 * source-progress guard.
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
  SessionGrammarRequest,
  SessionGrammarResult,
} from './sync-metadata-session-grammar-host'
import type { RealHostBudget } from '../../db/tests/real-host-budget'

type GuardedProfile = {
  role: 0 | 1
  accepted: boolean
  effect: `same-set` | `other-set` | `truncate`
  missedCommitBeforeM: boolean
}

/** The guarded-order history as shared grammar actions (steps 1–5 above). */
export function guardedOrderHistory(
  { accepted, effect, missedCommitBeforeM }: GuardedProfile,
  repeats: number,
): Array<SessionAction> {
  const key = effect === `other-set` ? 1 : 2
  return [
    { type: `begin` },
    { type: `upsert`, key: 2, metadata: false },
    { type: `commit` },
    ...(missedCommitBeforeM
      ? ([
          {
            type: `peerTx`,
            id: `before`,
            effects: [{ op: `metadata`, key: 1 }],
            delivery: `lose`,
          },
        ] as Array<SessionAction>)
      : []),
    {
      type: `peerTx`,
      id: `M`,
      effects: [{ op: `metadata`, key: 2 }],
      delivery: `withhold`,
    },
    { type: `begin` },
    { type: `collectionSet`, key: `cursor` },
    ...(effect === `truncate`
      ? ([{ type: `truncate` }] as Array<SessionAction>)
      : Array.from({ length: repeats }, (): SessionAction => ({
          type: `rowSet`,
          key,
        }))),
    { type: `hold`, reply: true },
    { type: `commit`, guard: accepted ? `accepted` : `refused` },
    ...((accepted
      ? [{ type: `deliver`, id: `M` }, { type: `release` }]
      : [
          { type: `release` },
          { type: `seed`, key: 2 },
          { type: `deliver`, id: `M` },
        ]) as Array<SessionAction>),
  ]
}

const profiles: Array<GuardedProfile> = ([0, 1] as const).flatMap((role) =>
  [false, true].flatMap((missedCommitBeforeM) => [
    ...([`same-set`, `other-set`, `truncate`] as const).map((effect) => ({
      role,
      accepted: true,
      effect,
      missedCommitBeforeM,
    })),
    ...([`same-set`, `truncate`] as const).map((effect) => ({
      role,
      accepted: false,
      effect,
      missedCommitBeforeM,
    })),
  ]),
)
const runName = ({
  accepted,
  effect,
  missedCommitBeforeM,
  role,
}: GuardedProfile) =>
  `guard ${accepted ? `accepts` : `refuses`} ${effect}${missedCommitBeforeM ? ` after a lost earlier commit` : ``}; tab ${role} elected`
const stateOf = (profile: GuardedProfile) => `partial: ${runName(profile)}`

export function registerGuardedOrderGrammar({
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
      statement: `A source-progress guard changes admission, not metadata's original commit order: an accepted later write supersedes an older withheld named write on the same object, or on every object when it truncates, and leaves it otherwise; a refused write writes nothing, so a later seed and then the older write decide the row.`,
      authority: `Session decisions 5, 6, 11, 21 and 23, through the shared session grammar and model (session receiving grammar RC5).`,
      limits: `${host}, the eager partial path, two keys, one guard, one withheld write and one held reply, with both elected roles.`,
    },
    owns,
    histories: {
      // The constructions reuse these same profile objects.
      arbitrary: fc.record({
        profile: fc.noShrink(fc.constantFrom(...profiles)),
        repeats: fc.integer({ min: 1, max: 3 }),
      }),
      fixedSeeds: [2220051],
      runs: 6,
      states: profiles.map(stateOf),
      constructed: profiles.map((profile) => ({
        name: stateOf(profile),
        enters: [stateOf(profile)],
        build: (input: { profile: GuardedProfile; repeats: number }) => ({
          ...input,
          profile,
        }),
      })),
    },
    resolve: ({
      profile,
      repeats,
    }: {
      profile: GuardedProfile
      repeats: number
    }) => ({
      profile,
      actions: guardedOrderHistory(profile, repeats),
    }),
    model: ({ profile, actions }) => [
      { path: `partial`, name: runName(profile), actions: actions.length },
    ],
    driver: ({ profile, actions }, observe) =>
      observeSessionRun(
        observe,
        { path: `partial`, name: runName(profile), actions: actions.length },
        actions,
        () =>
          receive({
            family: `session-grammar`,
            path: `partial`,
            role: profile.role,
            reloadThreshold: 0,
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
