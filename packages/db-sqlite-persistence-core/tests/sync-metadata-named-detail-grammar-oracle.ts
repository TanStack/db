/**
 * # A named transaction's detail refines it; it does not author another
 *
 * This oracle owns the promise that a withheld named peer transaction's late
 * notice reveals it at its original position and refines the unknown read
 * through it, without authoring it again, checked on this tab's source reads
 * (`metadata.row.get`), its rows and the stored metadata after every step. Each
 * host that registers it names the production code it owns in its own `owns`
 * list.
 *
 * ```ts
 * peer deletes row 1 in X with its notice withheld; this tab reconciles through X // → a held seed keeps row 1; the read infers only X's durable delete
 * X's notice arrives after a local update N of row 1                              // → N keeps the kind and merged row it was issued with
 * N writes no metadata                                                            // → row 1 keeps its metadata
 * a later unknown read                                                            // → judges only the stored objects that changed (D15)
 * ```
 *
 * A peer deletes row 1 in transaction X, and X's notice is withheld. This tab
 * first reads storage exactly through X by reconciling it: that unknown read
 * sees only X's durable deletion (D15), and a held `DbClient` seed keeps its
 * row because the read names no keys (D13). X's withheld notice later reveals
 * X at its original position (D6/D11). A later local update N was issued
 * over the row as it stood then, with its kind and merged row fixed at issue;
 * revealing X does not rejudge N. A metadata-free N keeps metadata, an
 * explicit N writes it, and a later genuine unknown read follows D15.
 *
 * Authority: decisions 6, 9, 11, 13, 15, 18 and 23 in
 * `docs/contributing/oracle-reviews/2026-10-22-sync-metadata-session.md`.
 * Decision 23 retires the old owner's metadata tail: X deleted row 1 and then
 * wrote its metadata in the same transaction, which the peer's own source
 * now rejects, so "the tail survives without a durable row" is no longer a
 * state. The fresh write at the end is a peer row write, because row 1 may
 * be gone.
 *
 * ## The history
 *
 * Shared session grammar actions (session receiving grammar RC4,
 * `docs/contributing/designs/session-receiving-grammar/README.md`):
 *
 * 1. With `seed`, a seed of row 1.
 * 2. `peerTx X`: a delete of row 1, withheld.
 * 3. `recover reconcile X`: the unknown read exactly through X.
 * 4. Successor N: none, a metadata-free update of row 1 (`keep`), or an
 *    update with metadata (`metadata`).
 * 5. `deliver X`.
 * 6. After the read: none; `known-prefix` reconciles X again; `unknown-suffix`
 *    loses a peer's metadata clear of row 1, then reads storage unknown.
 * 7. A later seed of row 1, then `peerTx fresh`: a row write of row 1.
 *
 * ## Observation and limits
 *
 * The shared comparison checks source reads after every action, durable
 * metadata after each unheld action, and rows, receipts and the other tab's
 * replica at settlement. One withheld X, at most one local successor and one
 * later read; an unavailable journal makes every recovery a reload.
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

type NamedProfile = {
  path: SessionGrammarPath
  role: 0 | 1
  seed: boolean
  successor: `none` | `keep` | `metadata`
  afterRead: `none` | `known-prefix` | `unknown-suffix`
}

/** The named-detail history as shared grammar actions (steps 1–7 above). */
export function namedDetailHistory({
  seed,
  successor,
  afterRead,
}: NamedProfile): Array<SessionAction> {
  return [
    ...(seed ? ([{ type: `seed`, key: 1 }] as Array<SessionAction>) : []),
    {
      type: `peerTx`,
      id: `X`,
      effects: [{ op: `delete`, key: 1 }],
      delivery: `withhold`,
    },
    { type: `recover`, kind: `reconcile`, id: `X` },
    ...(successor === `none`
      ? []
      : ([
          { type: `begin` },
          { type: `upsert`, key: 1, metadata: successor === `metadata` },
          { type: `commit` },
        ] as Array<SessionAction>)),
    { type: `deliver`, id: `X` },
    ...(afterRead === `known-prefix`
      ? ([
          { type: `recover`, kind: `reconcile`, id: `X` },
        ] as Array<SessionAction>)
      : afterRead === `unknown-suffix`
        ? ([
            {
              type: `peerTx`,
              id: `suffix`,
              effects: [{ op: `metadata-delete`, key: 1 }],
              delivery: `lose`,
            },
            { type: `recover`, kind: `unknown` },
          ] as Array<SessionAction>)
        : []),
    { type: `seed`, key: 1 },
    {
      type: `peerTx`,
      id: `fresh`,
      effects: [{ op: `row`, key: 1 }],
      delivery: `deliver`,
    },
  ]
}

const profiles: Array<NamedProfile> = (
  [`partial`, `full`, `on-demand`] as const
).flatMap((path) =>
  ([0, 1] as const).flatMap((role) =>
    [false, true].flatMap((seed) =>
      ([`none`, `keep`, `metadata`] as const).flatMap((successor) =>
        ([`none`, `known-prefix`, `unknown-suffix`] as const).map(
          (afterRead) => ({
            path,
            role,
            seed,
            successor,
            afterRead,
          }),
        ),
      ),
    ),
  ),
)
const runName = ({ seed, successor, afterRead, role }: NamedProfile) =>
  `named X${seed ? ` over a held seed` : ``}, successor ${successor}, after the read ${afterRead}; tab ${role} elected`
const stateOf = (profile: NamedProfile) =>
  `${profile.path}: ${runName(profile)}`

export function registerNamedDetailGrammar({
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
      statement: `A withheld named peer transaction's late notice reveals it at its original position and refines the unknown read through it, without authoring it again: a held seed survives the unknown read, a later local update keeps the kind and merged row it was issued with, a metadata-free update keeps metadata, and later genuine unknown reads follow D15.`,
      authority: `Session decisions 6, 9, 11, 13, 15, 18 and 23, through the shared session grammar and model (session receiving grammar RC4).`,
      limits: `${host}, one withheld delete, at most one local successor and one later read, an unavailable journal, on the partial, full and on-demand paths with both elected roles.`,
    },
    owns,
    histories: {
      // The constructions reuse these same profile objects.
      arbitrary: fc.record({
        profile: fc.noShrink(fc.constantFrom(...profiles)),
      }),
      fixedSeeds: [2220049],
      runs: 8,
      states: profiles.map(stateOf),
      constructed: profiles.map((profile) => ({
        name: stateOf(profile),
        enters: [stateOf(profile)],
        build: () => ({ profile }),
      })),
    },
    resolve: ({ profile }: { profile: NamedProfile }) => ({
      profile,
      actions: namedDetailHistory(profile),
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
