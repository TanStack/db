// @vitest-environment node
import { fc } from '@fast-check/vitest'
import {
  missingRowMetadataBatch,
  persistedPeerFullGrammar,
  persistedPeerGrammar,
  persistedPeerOnDemandGrammar,
  runSessionHistory,
  seedReinsertReloadReplay,
} from '../../db/tests/sync-metadata-session-oracle'
import { oracleProperty, violation } from '../../db/tests/oracle-property'
import {
  registerKeptMetadataDurabilityProperty,
  registerSeedReinsertReloadProperty,
} from './sync-metadata-session-campaign-oracle'
import { createSQLiteDriver } from './sync-metadata-session-sqlite-driver'
import {
  checkSessionRuns,
  completedSessionRuns,
  observeSessionRun,
  sessionRunCalibrations,
} from './sync-metadata-session-runs'
import type {
  SessionAction,
  SessionGrammar,
} from '../../db/tests/sync-metadata-session-oracle'
import type { SessionRun } from './sync-metadata-session-runs'

const productionPaths = [
  persistedPeerGrammar,
  persistedPeerFullGrammar,
  persistedPeerOnDemandGrammar,
]
async function check(
  history: ReadonlyArray<SessionAction>,
  productionPath: SessionGrammar,
) {
  return runSessionHistory(productionPath, history, () =>
    createSQLiteDriver(productionPath),
  )
}
// The seed/re-insert/reload replay through SQLite on each peer production
// path, with the model, driver, and comparison of the generated campaigns.
oracleProperty({
  id: `sync-metadata-session.sqlite-seed-reinsert-reload-replay`,
  law: {
    statement: `A source read through SQLite persistence gives what the same read gives on a bare Collection for the seed/re-insert/reload replay on every peer production path.`,
    authority: `The sync metadata session oracle's laws and decisions (packages/db/tests/sync-metadata-session-oracle.ts header).`,
    limits: `The one named replay on the three peer production paths.`,
  },
  owns: [`src/persisted.ts`, `src/sqlite-core-adapter.ts`],
  histories: productionPaths.map(({ name }) => name),
  label: (name) =>
    `receives the seed/re-insert/reload replay through SQLite (${name})`,
  resolve: (name) => ({
    productionPath: productionPaths.find((path) => path.name === name)!,
  }),
  model: ({ productionPath }) => [
    {
      path: productionPath.name,
      name: `history`,
      actions: seedReinsertReloadReplay.length,
    },
  ],
  driver: ({ productionPath }, observe) =>
    observeSessionRun(
      observe,
      {
        path: productionPath.name,
        name: `history`,
        actions: seedReinsertReloadReplay.length,
      },
      seedReinsertReloadReplay,
      () => check(seedReinsertReloadReplay, productionPath),
    ),
  check: (_plan, observations, owed) =>
    checkSessionRuns(observations, owed, { constructive: false }),
  timeout: 240_000,
})

// The peer action asserts actual requiresFullReload delivery before the
// shared comparison passes; the property changes no host premise.
registerSeedReinsertReloadProperty({
  property: `sync-metadata-session.sqlite-seed-reinsert-reload`,
  runHistory: check,
  owns: [`src/persisted.ts`, `src/sqlite-core-adapter.ts`],
})

/**
 * Direct durability is a separate cut from this tab's metadata read. Each
 * generated batch crosses implicit keeps with explicit writes and updates
 * with flat/inner equal re-inserts, before and after named/unknown reloads.
 *
 * The on-demand production path also reaches a host fact: a completed run
 * whose recovery crossed a cached prior-run version (row version 0 to 2 or
 * later). Every on-demand run of every batch reaches
 * it, so the batch construction enters it too.
 */
const recoveryState = `on-demand: recovery crossed a cached prior-run write`
const startupJournalState = `on-demand: journal included the cached prior-run write`
const crossedCachedStartup = (
  result: Awaited<ReturnType<typeof runSessionHistory>>,
) =>
  result.recoveryInputs.some(
    (input) => input.fromRowVersion === 0 && input.latestRowVersion >= 2,
  )
registerKeptMetadataDurabilityProperty({
  property: `sync-metadata-session.sqlite-kept-metadata-durability`,
  runHistory: check,
  owns: [`src/persisted.ts`, `src/sqlite-core-adapter.ts`],
  extraStates: [recoveryState],
  extraReached: (productionPath, result) =>
    productionPath.onDemand && crossedCachedStartup(result)
      ? [recoveryState]
      : [],
  timeout: 240_000,
})

// Each real peer notice is correlated by transaction ID in the native driver.
// Interleave a core application hold and retain metadata on the other key.
// The existing session model judges source reads after each action, then
// checks consumer state and SQLite durability. Notice kinds and the two key
// roles come from the generator rather than from the observed message.
const peerNoticeKinds = [
  `row`,
  `metadata`,
  `delete`,
  `reload`,
  `partial`,
  `partial gap`,
  `row gap`,
  `delete gap`,
  `delete gap without a held row`,
  `older peer metadata before a local keep`,
  `later peer metadata after a local keep`,
  `cached startup with unrelated write`,
  `cached startup with named write`,
] as const
type NativePeerInput = {
  notice: (typeof peerNoticeKinds)[number]
  key: 1 | 2
  hold: boolean
  keepsValue: boolean
  metadataWrites: number
}
const nativePeerInput: fc.Arbitrary<NativePeerInput> = fc.record({
  notice: fc.constantFrom(...peerNoticeKinds),
  key: fc.constantFrom<1 | 2>(1, 2),
  hold: fc.boolean(),
  keepsValue: fc.boolean(),
  metadataWrites: fc.integer({ min: 1, max: 3 }),
})
const leaderRoles = [0, 1] as const
const noticeCase = (notice: NativePeerInput[`notice`], leader: 0 | 1) =>
  `${notice} notice with tab ${leader} elected`
const isCachedStartup = (notice: NativePeerInput[`notice`]) =>
  notice === `cached startup with unrelated write` ||
  notice === `cached startup with named write`
const isLocalKeep = (notice: NativePeerInput[`notice`]) =>
  notice === `older peer metadata before a local keep` ||
  notice === `later peer metadata after a local keep`
const pathsFor = (notice: NativePeerInput[`notice`]) => {
  if (isCachedStartup(notice) || isLocalKeep(notice))
    return [persistedPeerOnDemandGrammar]
  if (notice === `partial` || notice === `partial gap`)
    return productionPaths.filter(({ fullRows }) => !fullRows)
  return productionPaths
}
const statesFor = (notice: NativePeerInput[`notice`]) =>
  pathsFor(notice).flatMap(({ name }) =>
    leaderRoles.map((leader) => `${name}: ${noticeCase(notice, leader)}`),
  )
oracleProperty({
  id: `sync-metadata-session.sqlite-peer-notices`,
  law: {
    statement: `A real peer's full row, partial update, metadata or delete remains a named source write on delivery or journal recovery. A reload preserves the shared session's unknown-write rules, including for a cached write from before the current run.`,
    authority: `Session decisions D9, D11, D15, D16 and D18 and the two-coordinator receiving path requested by #2272.`,
    limits: `Two real Browser coordinators sharing Node SQLite, with partial, full and on-demand peer production paths. Crosses immediate application, a core hold, one or two dropped notices followed by journal recovery, and recovery across the startup row version on the on-demand path.`,
  },
  owns: [
    `src/broadcast-coordinator.ts`,
    `src/persisted.ts`,
    `src/sqlite-core-adapter.ts`,
  ],
  histories: {
    arbitrary: nativePeerInput,
    fixedSeeds: [2272],
    runs: 8,
    states: peerNoticeKinds.flatMap(statesFor),
    constructed: peerNoticeKinds.map((notice) => ({
      name: `real peer ${notice} with a live neighboring row`,
      enters: statesFor(notice),
      build: (input: NativePeerInput) => ({ ...input, notice }),
    })),
  },
  resolve: ({ notice, key: selectedKey, hold, keepsValue, metadataWrites }) => {
    if (notice === `delete gap without a held row`) {
      // Row 2 is absent when this run sets its metadata. A peer inserts and
      // deletes row 2 while both notices are lost. The receiver never held
      // the row, but the recovered delete still clears its local metadata.
      const actions: Array<SessionAction> = [
        { type: `begin` },
        ...Array.from({ length: metadataWrites }, (): SessionAction => ({
          type: `rowSet`,
          key: 2,
        })),
        { type: `commit` },
        {
          type: `peer`,
          key: 2,
          notice: `row`,
          gap: `before-same-key-replacement`,
        },
        { type: `peer`, key: 2, notice: `delete`, gap: `unchanged-marker` },
      ]
      return { notice, actions }
    }
    if (isLocalKeep(notice)) {
      // A later local delete and set supersede this lost metadata notice,
      // including when the local commit prompts recovery. The next keeping
      // update recreates the row without making the local metadata durable.
      const { history } = missingRowMetadataBatch(metadataWrites)[0]!
      const actions: Array<SessionAction> =
        notice === `older peer metadata before a local keep`
          ? [
              {
                type: `peer`,
                key: 1,
                notice: `metadata`,
                gap: `before-same-key-replacement`,
              },
              ...history,
            ]
          : [
              ...history,
              { type: `peer`, key: 1, notice: `metadata`, gap: true },
            ]
      return { notice, actions }
    }
    if (notice === `cached startup with named write`) {
      const actions: Array<SessionAction> = [
        { type: `seed`, key: 1, bare: keepsValue },
        { type: `peer`, key: 1, notice: `row` },
      ]
      return { notice, actions }
    }
    if (notice === `cached startup with unrelated write`) {
      const actions: Array<SessionAction> = [
        { type: `seed`, key: 1, bare: keepsValue },
        { type: `begin` },
        { type: `upsert`, key: 2, metadata: true },
        { type: `commit` },
        { type: `peer`, key: 2, notice: `row` },
      ]
      return { notice, actions }
    }
    const gap =
      notice === `partial gap` ||
      notice === `row gap` ||
      notice === `delete gap`
    const key = gap ? 1 : selectedKey
    const other = key === 1 ? 2 : 1
    const peerNotice =
      notice === `partial gap`
        ? `partial`
        : notice === `row gap`
          ? `row`
          : notice === `delete gap`
            ? `delete`
            : notice
    const actions: Array<SessionAction> = [
      { type: `begin` },
      { type: `upsert`, key: other, metadata: true },
      ...(!gap ? [{ type: `upsert` as const, key, metadata: true }] : []),
      { type: `commit` },
      // Key 1 starts as a cached row in both tabs. The receiver's new client
      // seed remains visible after unknown storage reload, whereas replaying
      // an authored source transaction replaces it (D11/D13/D15).
      ...(gap ? [{ type: `seed` as const, key }] : []),
      ...(hold ? [{ type: `hold` as const }] : []),
      {
        type: `peer`,
        key,
        notice: peerNotice,
        keepsValue: peerNotice === `row` && keepsValue,
        gap,
      },
      ...(hold ? [{ type: `release` as const }] : []),
    ]
    return { notice, actions }
  },
  model: ({ notice, actions }) =>
    pathsFor(notice).flatMap(({ name }) =>
      leaderRoles.map((leader) => ({
        path: name,
        name: noticeCase(notice, leader),
        actions: actions.length,
      })),
    ),
  driver: async ({ notice, actions }, observe) => {
    for (const productionPath of pathsFor(notice))
      for (const leader of leaderRoles)
        await observeSessionRun(
          observe,
          {
            path: productionPath.name,
            name: noticeCase(notice, leader),
            actions: actions.length,
          },
          actions,
          () =>
            runSessionHistory(productionPath, actions, () =>
              createSQLiteDriver(productionPath, leader),
            ),
          isCachedStartup(notice)
            ? (result) =>
                result.recoveryInputs.some(
                  (input) => input.journalIncludesCachedStartup,
                )
                  ? [startupJournalState]
                  : []
            : undefined,
        )
  },
  check: ({ notice }, observations, owed) => {
    const verdict = checkSessionRuns(observations, owed)
    if (verdict.kind === `violation` || !isCachedStartup(notice)) return verdict
    const missingJournal = completedSessionRuns(observations).find(
      ({ facts }) => !facts?.includes(startupJournalState),
    )
    return missingJournal
      ? violation(`run`, missingJournal.name, startupJournalState)
      : verdict
  },
  reached: (_plan, observations) =>
    completedSessionRuns(observations)
      .filter(
        ({ facts }) =>
          facts === undefined || facts.includes(startupJournalState),
      )
      .map(({ path, name }) => `${path}: ${name}`),
  calibrations: [
    ...sessionRunCalibrations().map((calibration) => ({
      ...calibration,
      history: { constructed: `real peer row with a live neighboring row` },
    })),
    {
      name: `a startup run lacks journal evidence`,
      law: startupJournalState,
      history: {
        constructed: `real peer cached startup with unrelated write with a live neighboring row`,
      },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `run`
            ? { ...entry, value: { ...(entry.value as SessionRun), facts: [] } }
            : entry,
        ),
    },
  ],
  timeout: 90_000,
})
