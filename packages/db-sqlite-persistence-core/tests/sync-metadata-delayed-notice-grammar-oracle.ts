/**
 * # A late original notice keeps its commit order
 *
 * This oracle owns the promise that a late original metadata notice keeps its
 * commit order, checked on this tab's source reads (`metadata.row.get`), its
 * rows and the stored metadata after every step. Each host that registers it
 * names the production code it owns in its own `owns` list.
 *
 * ```ts
 * peer commits metadata M on row 2 with its notice withheld; a later effect, a baseline read, then M's notice // → a later same-key write or a known source truncate wins over M
 *                                                                                                             // → an unrelated write or a metadata-free update keeps M
 * an actually dropped row                                                                                     // → is a source delete: its clear governs older M and later seeds
 * fresh named metadata afterward                                                                              // → applies
 * ```
 *
 * A peer commits metadata M on row 2, and its notice to this tab is withheld.
 * A later source effect follows; then this tab reads its storage baseline;
 * then M's notice is delivered. Delivery reveals M at its original position:
 * a later same-key write or a known source truncate wins over M, an unrelated
 * write or a metadata-free update leaves M, and the baseline read judges only
 * changed objects (D15). An actual dropped row is a source delete, whose
 * metadata clear governs older M and later seeds. Fresh named metadata after
 * all of this still applies.
 *
 * Authority: decisions 5, 6, 9, 11, 15, 18 and 23 in
 * `docs/contributing/oracle-reviews/2026-10-22-sync-metadata-session.md`.
 * Decision 23 retargets the family: M and every metadata prefix name a row
 * that exists, and "keep" is a metadata-free update of the present row.
 *
 * ## The history
 *
 * Every step is a shared session grammar action (session receiving grammar
 * RC1, `docs/contributing/designs/session-receiving-grammar/README.md`):
 *
 * 1. Prefix. This tab writes row 2, then its metadata `repeats` times (or
 *    row 2 with metadata, for a keep). The no-prefix variant writes row 2
 *    without metadata; the dropped-row variant writes a bare seed of row 2,
 *    then metadata-free updates of it.
 * 2. `peerTx M`: metadata on row 2, notice withheld.
 * 3. The later effect: this tab's set, delete, metadata-free update or
 *    truncate, or a peer's set, delete or truncate, on row 2 (same) or row 1
 *    (other).
 * 4. `recover unknown`: this tab reads its storage baseline.
 * 5. Dropped row only: optionally a later seed of row 2 with metadata.
 * 6. Informed recovery only: a key-1 metadata suffix whose notices are lost,
 *    then one delivered; the receiver recovers without names.
 * 7. `deliver M`.
 * 8. No-prefix and dropped-row only: fresh named metadata on row 2 (a peer
 *    row write when the truncate removed the row).
 *
 * The model alone decides each expectation (grammar R2). A retained
 * journal may let the receiver learn M by name earlier; the driver reports
 * that as a named-journal recovery input, an admissible alternative (R3).
 *
 * ## Observation and limits
 *
 * The shared comparison checks source reads after every action, durable
 * metadata after each unheld action, and rows, receipts and the other tab's
 * replica at settlement. Not covered: more than one withheld notice, resets,
 * and reads during the delivery itself.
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

export type DelayedVariant =
  `ordinary` | `informed-recovery` | `unwritten-prefix` | `dropped-row`
type Successor =
  | `same-set`
  | `same-clear`
  | `other-set`
  | `other-clear`
  | `same-keep`
  | `truncate`
export type DelayedNoticeHistory = {
  path: SessionGrammarPath
  role: 0 | 1
  noJournal: boolean
  source: `local` | `peer`
  successor: Successor
  repeats: number
  seedAfterRowDrop: boolean
}

const paths = [`partial`, `full`, `on-demand`] as const
const roles = [0, 1] as const
const peerTx = (
  id: string,
  effects: Array<PeerEffect>,
  delivery: `deliver` | `withhold` | `lose`,
): SessionAction => ({ type: `peerTx`, id, effects, delivery })

/** The delayed-notice history as shared grammar actions (steps 1–8 above). */
export function delayedNoticeHistory(
  variant: DelayedVariant,
  history: DelayedNoticeHistory,
): Array<SessionAction> {
  const { source, successor, repeats } = history
  const actions: Array<SessionAction> = []
  if (variant === `dropped-row`)
    actions.push({ type: `seed`, key: 2, narrow: true, bare: true })
  actions.push({ type: `begin` })
  if (successor === `same-keep`)
    actions.push({ type: `upsert`, key: 2, metadata: true })
  else if (variant === `dropped-row`)
    for (let repeat = 0; repeat < repeats; repeat++)
      actions.push({ type: `upsert`, key: 2, metadata: false })
  else {
    actions.push({ type: `upsert`, key: 2, metadata: false })
    if (variant !== `unwritten-prefix`)
      for (let repeat = 0; repeat < repeats; repeat++)
        actions.push({ type: `rowSet`, key: 2 })
  }
  actions.push({ type: `commit` })
  actions.push(peerTx(`M`, [{ op: `metadata`, key: 2 }], `withhold`))
  const key = successor.startsWith(`other`) ? 1 : 2
  const clear = successor.endsWith(`clear`)
  if (source === `local`) {
    actions.push({ type: `begin` })
    actions.push(
      successor === `truncate`
        ? { type: `truncate` }
        : successor === `same-keep`
          ? { type: `upsert`, key: 2, metadata: false }
          : { type: clear ? `rowDelete` : `rowSet`, key },
    )
    actions.push({ type: `commit` })
  } else
    actions.push(
      peerTx(
        `N`,
        [
          successor === `truncate`
            ? { op: `truncate` }
            : { op: clear ? `metadata-delete` : `metadata`, key },
        ],
        `deliver`,
      ),
    )
  actions.push({ type: `recover`, kind: `unknown` })
  if (variant === `dropped-row` && history.seedAfterRowDrop)
    actions.push({ type: `seed`, key: 2 })
  if (variant === `informed-recovery`) {
    for (let index = 0; index < repeats + 5; index++)
      actions.push(
        peerTx(`suffix ${index}`, [{ op: `metadata`, key: 1 }], `lose`),
      )
    actions.push(peerTx(`exposing`, [{ op: `metadata`, key: 1 }], `deliver`))
  }
  actions.push({ type: `deliver`, id: `M` })
  if (variant === `unwritten-prefix` || variant === `dropped-row`)
    actions.push(
      peerTx(
        `fresh`,
        [{ op: successor === `truncate` ? `row` : `metadata`, key: 2 }],
        `deliver`,
      ),
    )
  return actions
}

type Profile = Omit<DelayedNoticeHistory, `repeats`>
const effects: Array<Pick<Profile, `source` | `successor`>> = [
  ...([`local`, `peer`] as const).flatMap((source) =>
    ([`same-set`, `same-clear`, `other-set`, `other-clear`] as const).map(
      (successor) => ({ source, successor }),
    ),
  ),
  { source: `local`, successor: `same-keep` },
]
const allProfiles: Array<Profile> = paths.flatMap((path) =>
  roles.flatMap((role) =>
    [false, true].flatMap((noJournal) =>
      effects.map((effect) => ({
        path,
        role,
        noJournal,
        seedAfterRowDrop: false,
        ...effect,
      })),
    ),
  ),
)
const base = (profile: Profile) =>
  profile.noJournal &&
  profile.source === `local` &&
  profile.successor === `other-set`

/** The constructed profiles of each variant, as the old campaign had them. */
export function delayedProfiles(variant: DelayedVariant): Array<Profile> {
  if (variant === `dropped-row`)
    return allProfiles.filter(base).flatMap((profile) =>
      [false, true].map((seedAfterRowDrop) => ({
        ...profile,
        source: `peer` as const,
        successor: `truncate` as const,
        seedAfterRowDrop,
      })),
    )
  if (variant === `informed-recovery`)
    return allProfiles.filter(
      (profile) =>
        !profile.noJournal &&
        profile.source === `local` &&
        profile.successor === `same-keep`,
    )
  if (variant === `unwritten-prefix`)
    return allProfiles.filter(base).flatMap((profile) =>
      (
        [
          [`local`, `truncate`],
          [`local`, `other-set`],
          [`peer`, `truncate`],
        ] as const
      ).map(([source, successor]) => ({ ...profile, source, successor })),
    )
  return allProfiles
}

export const delayedRunName = (history: Profile) =>
  `${history.source} ${history.successor} after withheld M; ${history.noJournal ? `unavailable` : `retained`} journal${history.seedAfterRowDrop ? `; seed after the drop` : ``}; tab ${history.role} elected`

export function registerDelayedNoticeGrammar({
  property,
  owns,
  realHost,
  host,
  variant,
  receive,
}: {
  property: string
  owns: Array<string>
  /** A real-host receiver's budget (`realHostBudget()`): its bases and, at pull-request size, a covering subset of its constructions and calibrations. Absent for the Node owners, which run in full. */
  realHost?: RealHostBudget
  /** The receiving host, for the law's limits. */
  host: string
  variant: DelayedVariant
  receive: (request: SessionGrammarRequest) => Promise<SessionGrammarResult>
}) {
  const profiles = delayedProfiles(variant)
  const stateOf = (profile: Profile) =>
    `${profile.path}: ${delayedRunName(profile)}`
  withRealHost(
    realHost,
    oracleProperty,
  )({
    id: property,
    law: {
      statement: `Late delivery of a withheld metadata notice reveals it at its original commit position: a later same-key write or a known source truncate wins, an unrelated write or a metadata-free update keeps it, and an unknown baseline read judges only changed objects. An actual dropped row's metadata clear governs older metadata and later seeds, and fresh named metadata still applies.`,
      authority: `Session decisions 5, 6, 9, 11, 15, 18 and 23, through the shared session grammar and model (session receiving grammar RC1).`,
      limits: `${host}, the ${variant} variant, two keys, one withheld notice, one later effect, the journal retained or unavailable, and the partial, full and on-demand paths with both elected roles.`,
    },
    owns,
    histories: {
      arbitrary: fc.record({
        // The constructions below reuse these same profile objects, so the
        // arbitrary can take each constructed history back.
        profile: fc.noShrink(fc.constantFrom(...profiles)),
        repeats: fc.integer({
          min: variant === `unwritten-prefix` ? 0 : 1,
          max: 3,
        }),
      }),
      fixedSeeds: [2220045],
      runs: 8,
      states: profiles.map(stateOf),
      constructed: profiles.map((profile) => ({
        name: stateOf(profile),
        enters: [stateOf(profile)],
        build: (input: { profile: Profile; repeats: number }) => ({
          ...input,
          profile,
        }),
      })),
    },
    resolve: ({ profile, repeats }: { profile: Profile; repeats: number }) => {
      const history = { ...profile, repeats }
      return { history, actions: delayedNoticeHistory(variant, history) }
    },
    model: ({ history, actions }) => [
      {
        path: history.path,
        name: delayedRunName(history),
        actions: actions.length,
      },
    ],
    driver: ({ history, actions }, observe) =>
      observeSessionRun(
        observe,
        {
          path: history.path,
          name: delayedRunName(history),
          actions: actions.length,
        },
        actions,
        () =>
          receive({
            family: `session-grammar`,
            path: history.path,
            role: history.role,
            reloadThreshold: history.noJournal
              ? 0
              : variant === `informed-recovery`
                ? 4
                : undefined,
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
