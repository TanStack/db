/**
 * # A coherent unknown read governs older withheld metadata
 *
 * This oracle owns the promise that a named peer write that commits between a
 * recovery's response and its storage read yields to the metadata that read
 * infers, checked on this tab's source reads (`metadata.row.get`), its rows and
 * the stored metadata after every step. Each host that registers it names the
 * production code it owns in its own `owns` list.
 *
 * ```ts
 * peer writes M after this tab's recovery response, before the recovery reads storage // → the metadata the read infers wins over M
 * a read that finds only metadata this tab already knows                              // → supplies no authority against M
 * M's withheld notice arrives later                                                   // → reveals M at its original position
 * ```
 *
 * An unknown read establishes only changed objects, at the position where it
 * actually reads storage (D15/D18). A named peer write M that commits after
 * this tab's recovery response was requested, but before that recovery
 * reads storage, must yield to the metadata N that the read infers. A read
 * that finds the metadata this tab already knows supplies no authority
 * against M (D6/D11). Delivering M's withheld notice afterwards reveals M at
 * its original position; it does not author M again.
 *
 * Authority: decisions 6, 11, 15, 18 and 23 in
 * `docs/contributing/oracle-reviews/2026-10-22-sync-metadata-session.md`.
 *
 * ## The history
 *
 * Every step is an action of the shared session grammar, judged by the
 * shared model and comparison (`runSessionHistory`), as the session receiving
 * grammar's reconstruction RC6 describes
 * (`docs/contributing/designs/session-receiving-grammar/README.md`):
 *
 * 1. This tab writes row 1's and row 2's metadata over source-backed rows.
 * 2. It arms a recovery hold at the response phase.
 * 3. A peer writes row 1's metadata with a lost notice, then restores it
 *    with a delivered one. The second notice exposes the gap, so this tab
 *    requests a recovery, whose response the hold keeps before storage is
 *    read. The restore leaves row 1 as this tab knows it, so the pair
 *    supplies no competing authority.
 * 4. The peer writes M on row 2 and its notice is withheld; then N on row 2,
 *    whose notice is lost. N is `changed` (a new value), `clear` (a metadata
 *    delete) or `equal` (the value row 2 had before M).
 * 5. The hold is released: the recovery reads storage, the coherent read R.
 * 6. M's withheld notice is delivered.
 * 7. Unless N is equal, the peer rewrites every stored row unchanged. That
 *    snapshot's notice names no keys, so this tab reads storage again.
 *
 * Generator dimensions: production path (partial, full, on-demand), elected
 * tab, N's kind, and how many metadata-free row-2 updates precede the
 * baseline. The journal is unavailable (reload threshold 0), so each
 * recovery is an unknown read and the model's answer follows from the
 * history alone.
 *
 * ## Observation and limits
 *
 * The shared comparison checks this tab's source reads after every action,
 * its durable metadata after each unheld action, and rows, receipts and the
 * other tab's replica at settlement. Reach requires the actual unknown read.
 * Not covered: reads during the held response itself, a retained journal,
 * and more than one withheld notice.
 */
import { fc } from '@fast-check/vitest'
import { oracleProperty } from '../../db/tests/oracle-property'
import { withRealHost } from '../../db/tests/real-host-budget'
import { sessionGrammarPaths } from './sync-metadata-session-paths'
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
  SessionGrammarRequest,
  SessionGrammarResult,
} from './sync-metadata-session-grammar-host'
import type { RealHostBudget } from '../../db/tests/real-host-budget'

type CoherentRead = `changed` | `clear` | `equal`
type CoherentPath = keyof typeof sessionGrammarPaths
type CoherentHistory = {
  path: CoherentPath
  role: 0 | 1
  read: CoherentRead
  repeats: number
}

const coherentReads = [`changed`, `clear`, `equal`] as const
const paths = Object.keys(sessionGrammarPaths) as Array<CoherentPath>
const roles = [0, 1] as const

const peerTx = (
  id: string,
  effects: Array<PeerEffect>,
  delivery: `deliver` | `withhold` | `lose`,
): SessionAction => ({ type: `peerTx`, id, effects, delivery })

/** The coherent-read history as shared grammar actions (steps 1–7 above). */
export function coherentReadHistory({
  read,
  repeats,
}: Pick<CoherentHistory, `read` | `repeats`>): Array<SessionAction> {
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
    peerTx(`gap`, [{ op: `metadata`, key: 1 }], `lose`),
    peerTx(`trigger`, [{ op: `metadata`, key: 1, restores: `gap` }], `deliver`),
    peerTx(`M`, [{ op: `metadata`, key: 2 }], `withhold`),
    peerTx(
      `N`,
      [
        read === `clear`
          ? { op: `metadata-delete`, key: 2 }
          : read === `equal`
            ? { op: `metadata`, key: 2, restores: `M` }
            : { op: `metadata`, key: 2 },
      ],
      `lose`,
    ),
    { type: `release` },
    { type: `deliver`, id: `M` },
    ...(read === `equal`
      ? []
      : [peerTx(`stutter`, [{ op: `snapshot` }], `deliver`)]),
  ]
}

const runName = ({ read, role }: CoherentHistory) =>
  `coherent ${read} read with tab ${role} elected`
const stateFor = (history: CoherentHistory) =>
  `${history.path}: ${runName(history)}`
const coherentReadFact = `the actual recovery read storage without names`
const coherentStates = paths.flatMap((path) =>
  roles.flatMap((role) =>
    coherentReads.map((read) => stateFor({ path, role, read, repeats: 1 })),
  ),
)

export function registerCoherentReadGrammar({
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
      statement: `A named peer metadata write M that commits between a recovery's response and its storage read yields to the metadata that read infers; an effect-free read supplies no authority against M, and M's late notice reveals M at its original position.`,
      authority: `Session decisions 6, 11, 15, 18 and 23, through the shared session grammar and model (session receiving grammar RC6).`,
      limits: `${host} with two real coordinators on the partial, full and on-demand paths, both elected roles, one held response, one withheld notice and an unavailable journal. Reads during the held response are not observed.`,
    },
    owns,
    histories: {
      arbitrary: fc.record({
        path: fc.noShrink(fc.constantFrom(...paths)),
        role: fc.noShrink(fc.constantFrom(...roles)),
        read: fc.noShrink(fc.constantFrom(...coherentReads)),
        repeats: fc.integer({ min: 1, max: 3 }),
      }),
      fixedSeeds: [2272],
      runs: 6,
      states: coherentStates,
      constructed: paths.flatMap((path) =>
        roles.flatMap((role) =>
          coherentReads.map((read) => ({
            name: `${path}: response before M before coherent ${read} read; tab ${role} elected`,
            enters: [stateFor({ path, role, read, repeats: 1 })],
            build: (input: CoherentHistory) => ({
              ...input,
              path,
              role,
              read,
            }),
          })),
        ),
      ),
    },
    resolve: (history: CoherentHistory) => ({
      history,
      actions: coherentReadHistory(history),
    }),
    model: ({ history, actions }) => [
      { path: history.path, name: runName(history), actions: actions.length },
    ],
    driver: ({ history, actions }, observe) =>
      observeSessionRun(
        observe,
        {
          path: history.path,
          name: runName(history),
          actions: actions.length,
        },
        actions,
        () =>
          receive({
            family: `session-grammar`,
            path: history.path,
            role: history.role,
            reloadThreshold: 0,
            actions,
          }),
        (result) =>
          result.recoveryInputs.some(
            (input) => input.type === `unknown-storage-observation`,
          )
            ? [coherentReadFact]
            : [],
      ),
    check: (_plan, observations, owed) => checkSessionRuns(observations, owed),
    reached: (_plan, observations) =>
      completedSessionRuns(observations).flatMap(({ path, name, facts }) =>
        facts?.includes(coherentReadFact) ? [`${path}: ${name}`] : [],
      ),
    calibrations: sessionRunCalibrations().map((calibration) => ({
      ...calibration,
      history: {
        constructed: `partial: response before M before coherent changed read; tab 0 elected`,
      },
    })),
    timeout: 120_000,
  })
}
