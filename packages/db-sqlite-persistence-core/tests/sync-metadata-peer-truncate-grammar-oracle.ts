/**
 * # A peer's truncate or delete is judged by what storage holds
 *
 * This oracle owns the promise that a peer's truncate or row delete is judged
 * by what storage holds, checked on this tab's source reads
 * (`metadata.row.get`), its rows and the stored metadata after every step. Each
 * host that registers it names the production code it owns in its own `owns`
 * list.
 *
 * ```ts
 * a peer truncates or deletes row 1; this tab learns it by a full reload // → the reload infers only the stored objects that changed
 *                                                                        // → a dropped row is a source delete and clears its metadata
 * newer local metadata during an older reconciliation                    // → survives
 * fresh named writes afterward                                           // → apply
 * ```
 *
 * Another tab truncates storage, or deletes row 1. This tab learns it from a
 * delivered notice, from an exact-ID reconciliation of the lost notice, or
 * from the recovery a later gap starts. A truncate's notice names no keys,
 * so this tab reads storage and infers only the objects that changed (D15):
 * a dropped row is a source delete, which also clears its metadata. A
 * delivered delete is a named write (D11). Newer local metadata written
 * before an old reconciliation stays, because the reconciliation infers only
 * changes. Fresh named writes afterwards apply.
 *
 * Authority: decisions 11, 13, 15 and 23 in
 * `docs/contributing/oracle-reviews/2026-10-22-sync-metadata-session.md`.
 * Decision 23 retires the old owner's "already-absent metadata" retention:
 * row 2 now exists before its metadata, the post-truncate metadata profile is
 * illegal for the peer's own source and is removed, and the fresh write is a
 * peer row write because the truncate may have removed row 2.
 *
 * ## The history
 *
 * Shared session grammar actions (session receiving grammar RC8,
 * `docs/contributing/designs/session-receiving-grammar/README.md`):
 *
 * 1. `begin truncate upsert(1, metadata) commit`.
 * 2. `begin upsert(2) rowSet(2)×repeats commit`.
 * 3. `peerTx`: a truncate, or a delete of row 1; delivered or lost.
 * 4. Optionally newer local metadata on row 2.
 * 5. Reconcile: `recover reconcile`; gap: a local cursor commit exposes the
 *    lost notice.
 * 6. Optionally a later `DbClient` seed of row 1 with metadata. Row 1 is
 *    source-written, and both peer operations drop it: a truncate's drop is
 *    inferred from storage as a source delete (D15), and a delivered delete
 *    is a named source write (D11). A seed is older than every source write
 *    (D4), so it supplies neither the row nor its metadata. Row 1 is the
 *    seeded key because no later write touches it, so the settled consumer
 *    rows still show a seed that production wrongly applied.
 * 7. `peerTx fresh`: a row write of row 2, delivered.
 *
 * ## Observation and limits
 *
 * The shared comparison checks source reads after every action, durable
 * metadata after each unheld action, and rows, receipts and the other tab's
 * replica at settlement. One peer source operation, two keys, no reset.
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

type TruncateProfile = {
  path: SessionGrammarPath
  role: 0 | 1
  operation: `truncate` | `delete`
  delivery: `direct` | `reconcile` | `gap`
  newer: boolean
  lateSeed: boolean
}

/** The peer source operation history as grammar actions (steps 1–7). */
export function peerTruncateHistory(
  { operation, delivery, newer, lateSeed }: TruncateProfile,
  repeats: number,
): Array<SessionAction> {
  return [
    { type: `begin` },
    { type: `truncate` },
    { type: `upsert`, key: 1, metadata: true },
    { type: `commit` },
    { type: `begin` },
    { type: `upsert`, key: 2, metadata: false },
    ...Array.from({ length: repeats }, (): SessionAction => ({
      type: `rowSet`,
      key: 2,
    })),
    { type: `commit` },
    {
      type: `peerTx`,
      id: `operation`,
      effects: [
        operation === `truncate`
          ? { op: `truncate` }
          : { op: `delete`, key: 1 },
      ],
      delivery: delivery === `direct` ? `deliver` : `lose`,
    },
    ...(newer
      ? ([
          { type: `begin` },
          { type: `rowSet`, key: 2 },
          { type: `commit` },
        ] as Array<SessionAction>)
      : []),
    ...(delivery === `reconcile`
      ? ([
          { type: `recover`, kind: `reconcile`, id: `operation` },
        ] as Array<SessionAction>)
      : delivery === `gap`
        ? ([
            { type: `begin` },
            { type: `collectionSet`, key: `cursor` },
            { type: `commit` },
          ] as Array<SessionAction>)
        : []),
    ...(lateSeed ? ([{ type: `seed`, key: 1 }] as Array<SessionAction>) : []),
    {
      type: `peerTx`,
      id: `fresh`,
      effects: [{ op: `row`, key: 2 }],
      delivery: `deliver`,
    },
  ]
}

const profiles: Array<TruncateProfile> = (
  [`partial`, `full`, `on-demand`] as const
).flatMap((path) =>
  ([0, 1] as const).flatMap((role) =>
    ([`truncate`, `delete`] as const).flatMap((operation) =>
      ([`direct`, `reconcile`, `gap`] as const).flatMap((delivery) =>
        [false, true].flatMap((newer) =>
          [false, true].map((lateSeed) => ({
            path,
            role,
            operation,
            delivery,
            newer,
            lateSeed,
          })),
        ),
      ),
    ),
  ),
)
const runName = ({
  operation,
  delivery,
  newer,
  lateSeed,
  role,
}: TruncateProfile) =>
  `peer ${operation}, ${delivery}${newer ? `, newer local metadata` : ``}${lateSeed ? `, later seed` : ``}; tab ${role} elected`
const stateOf = (profile: TruncateProfile) =>
  `${profile.path}: ${runName(profile)}`

export function registerPeerTruncateGrammar({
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
      statement: `A peer's source truncate or row delete reaches this tab as a full reload (or a named delete when delivered), which infers only changed stored objects: a dropped row is a source delete that clears its metadata, newer local metadata survives an old reconciliation, and fresh named writes still apply.`,
      authority: `Session decisions 11, 13, 15 and 23, through the shared session grammar and model (session receiving grammar RC8).`,
      limits: `${host}, one peer truncate or delete delivered directly, reconciled by ID, or exposed by a local gap, on the partial, full and on-demand paths with both elected roles. An unavailable journal makes every recovery a reload.`,
    },
    owns,
    histories: {
      // The constructions reuse these same profile objects.
      arbitrary: fc.record({
        profile: fc.noShrink(fc.constantFrom(...profiles)),
        repeats: fc.integer({ min: 1, max: 3 }),
      }),
      fixedSeeds: [2220048],
      runs: 8,
      states: profiles.map(stateOf),
      constructed: profiles.map((profile) => ({
        name: stateOf(profile),
        enters: [stateOf(profile)],
        build: (input: { profile: TruncateProfile; repeats: number }) => ({
          ...input,
          profile,
        }),
      })),
    },
    resolve: ({
      profile,
      repeats,
    }: {
      profile: TruncateProfile
      repeats: number
    }) => ({
      profile,
      actions: peerTruncateHistory(profile, repeats),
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
