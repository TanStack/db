// @vitest-environment node
import { isDeepStrictEqual } from 'node:util'
import { fc } from '@fast-check/vitest'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import {
  RecoveryComparisonError,
  recoveryInterruptions,
  recoveryPhases,
  recoverySchedulesOf,
  recoveryValueArbitrary,
  runRecoverySchedule,
} from '../../db/tests/sync-metadata-recovery-oracle'
import {
  absentMarker,
  cachedMetadata,
  cachedRow,
  persistedPeerOnDemandGrammar,
  persistedReadUnhydratedGrammar,
} from '../../db/tests/sync-metadata-session-oracle'
import {
  PersistedOperationFailed,
  createSQLiteDriver,
  restoreMetadataKey,
} from './sync-metadata-session-sqlite-driver'
import { createEventGate } from './persisted-support'
import type { Observation } from '../../db/tests/oracle-property'
import type { RecoverySchedule } from '../../db/tests/sync-metadata-recovery-oracle'

/**
 * The recovery oracle (`sync-metadata-recovery-oracle.ts`) holds a recovery
 * at its response, storage-read, or application boundary, interrupts it with
 * a seed, a peer write, or cleanup, and compares source reads and durable
 * metadata with the session model at every held and completed cut (D15,
 * D9/D18; cleanup invalidates the sync run). `runRecoverySchedule` throws
 * the first cut whose reads or metadata differ from the model, and returns
 * the recovery events it saw and how many cuts it compared.
 *
 * History: one payload value. Its plan is the constructive batch of all 18
 * schedules (phase × interruption × seed metadata), so every generated history
 * is the construction that enters every declared state. A schedule reaches
 * its state when it passed every cut, saw its own phase, and compared at
 * least seven cuts: fewer means the schedule did not compare its declared cut.
 */
const property = `sync-metadata-session.sqlite-recovery-schedules`
const stateOf = (schedule: RecoverySchedule) =>
  `${schedule.phase}/${schedule.interruption}/${schedule.bare}`
const states = recoveryPhases.flatMap((phase) =>
  recoveryInterruptions.flatMap((interruption) =>
    [false, true].map((bare) => `${phase}/${interruption}/${bare}`),
  ),
)
type ScheduleRun = {
  schedule: string
  failure: string | null
  sawPhase: boolean
  checkpoints: number
}
const scheduleRuns = (observations: ReadonlyArray<Observation>) =>
  observations
    .filter((observation) => observation.checkpoint === `schedule`)
    .map((observation) => observation.value as ScheduleRun)
const comparedItsCut = (run: ScheduleRun) =>
  run.sawPhase && run.checkpoints >= 7

oracleProperty<number, Array<string>, Array<RecoverySchedule>>({
  id: property,
  law: {
    statement: `A recovery held at its response, storage-read, or application boundary and interrupted by a seed, a peer write, or cleanup keeps source reads and durable metadata equal to the session model at every held and completed cut; recovery and cleanup write no metadata.`,
    authority: `Sync metadata session oracle decisions D9, D15 and D18 and the glossary's sync run invalidation (packages/db/tests/sync-metadata-recovery-oracle.ts).`,
    limits: `One recovery, two rows, on-demand SQLite, a seed, peer write or cleanup at one held boundary. No expiry, generation rotation, restart, leadership turnover, Chromium OPFS or Electron IPC claim follows.`,
  },
  owns: [`src/persisted.ts`, `src/sqlite-core-adapter.ts`],
  histories: {
    arbitrary: recoveryValueArbitrary,
    runs: 8,
    fixedSeeds: [2220035],
    states,
    constructed: [
      {
        name: `every recovery schedule`,
        enters: states,
        build: (value) => value,
      },
    ],
  },
  resolve: recoverySchedulesOf,
  model: (batch) => batch.map(stateOf),
  driver: async (batch, observe) => {
    for (const schedule of batch) {
      let run: ScheduleRun
      try {
        const outcome = await runRecoverySchedule(schedule, () =>
          createSQLiteDriver(persistedPeerOnDemandGrammar),
        )
        run = {
          schedule: stateOf(schedule),
          failure: null,
          sawPhase: outcome.events.includes(schedule.phase),
          checkpoints: outcome.checkpoints,
        }
      } catch (error) {
        // Only the schedule's first differing cut is the observation the law
        // judges. A setup, timing or cleanup failure (an AggregateError with
        // cleanup failures, or any other cause) surfaces as itself.
        if (
          error instanceof AggregateError ||
          !(error instanceof Error) ||
          !(error.cause instanceof RecoveryComparisonError)
        )
          throw error
        run = {
          schedule: stateOf(schedule),
          failure: error.message,
          sawPhase: false,
          checkpoints: 0,
        }
      }
      observe(`schedule`, run)
    }
  },
  check: (_batch, observations, owed) => {
    const runs = scheduleRuns(observations)
    for (const [index, run] of runs.entries()) {
      if (run.schedule !== owed[index])
        return violation(
          `schedule`,
          `schedule ${index} is not the schedule the plan owes there`,
          `every owed schedule is observed`,
          { actual: run.schedule, expected: owed[index] ?? null },
        )
      if (run.failure !== null)
        return violation(
          `schedule`,
          run.failure,
          `recovery preserves the session model's reads and metadata`,
        )
      if (!comparedItsCut(run))
        return violation(
          `schedule`,
          `recovery schedule ${run.schedule} did not compare its declared cut`,
          `recovery compares its declared cut`,
          {
            actual: { sawPhase: run.sawPhase, checkpoints: run.checkpoints },
            expected: { sawPhase: true, checkpoints: `at least 7` },
          },
        )
    }
    if (runs.length < owed.length)
      return violation(
        `schedules`,
        `${owed.length - runs.length} owed schedules were not observed`,
        `every owed schedule is observed`,
        { actual: runs.length, expected: owed.length },
      )
    return pass
  },
  reached: (_batch, trace) =>
    scheduleRuns(trace)
      .filter((run) => run.failure === null && comparedItsCut(run))
      .map((run) => run.schedule),
  calibrations: [
    {
      name: `a schedule that did not compare its declared cut`,
      law: `recovery compares its declared cut`,
      corrupt: (trace) => {
        const at = trace.findIndex((entry) => entry.checkpoint === `schedule`)
        if (at < 0) return undefined
        return trace.map((entry, index) =>
          index === at
            ? {
                ...entry,
                value: { ...(entry.value as ScheduleRun), checkpoints: 6 },
              }
            : entry,
        )
      },
    },
  ],
  timeout: 120_000,
})

/**
 * The row and baseline metadata enter core with the recovered partial update.
 * Under D15 a newer stored row that this run has not seen supplies its
 * metadata after an unknown notice. A known cache read keeps a named clear
 * (D18). Under D21, an update that aborts before handoff contributes neither
 * the row nor its recovery metadata to the source's next read.
 */
const baselineRecoveryStates = [
  `cached baseline`,
  `cached baseline without an abort signal`,
  `cached baseline followed by a late seed`,
  `cached baseline after a named metadata clear`,
  `cached baseline after a local metadata clear`,
  `cached peer baseline after reloading a deleted bare seed`,
  `cached peer baseline after reloading a deleted metadata seed`,
  `unobserved peer baseline`,
  `unobserved peer baseline followed by a late seed`,
  `unobserved peer baseline after truncate`,
  `unobserved peer baseline after named clear`,
  `unobserved peer baseline after named set`,
  `unobserved peer baseline clears older metadata`,
  `unobserved peer baseline with unchanged metadata absence`,
  `unobserved peer baseline after deleted bare seed`,
  `unobserved peer baseline with a source metadata set`,
  `unobserved peer baseline with a source metadata clear`,
  `abort before core acceptance`,
  `cleanup during recovery handoff`,
] as const
type BaselineHistory = {
  mode: (typeof baselineRecoveryStates)[number]
  value: number
}

const reloadDemandStates = [`active`, `retired`] as const
const reloadRowStates = [`unchanged row`, `changed row`] as const
const reloadNotices = [
  `unknown`,
  `unknown metadata clear`,
  `named`,
  `named row and collection metadata`,
  `replayed row`,
  `replayed metadata`,
  `rejected gap pull`,
] as const
const reloadFollowups = [
  `source insert`,
  `late seed`,
  `late seed while the reload is held`,
] as const
type ReloadAuthorityHistory = {
  demand: (typeof reloadDemandStates)[number] | `new demand`
  notice:
    | (typeof reloadNotices)[number]
    | `named metadata after an unknown reload`
    | `named metadata after a completed row comparison`
    | `named reload after a local row write`
  row: (typeof reloadRowStates)[number]
  followup: (typeof reloadFollowups)[number]
  value: number
}
const reloadAuthorityState = ({
  demand,
  notice,
  row,
  followup,
}: Omit<ReloadAuthorityHistory, `value`>) =>
  `${demand} / ${notice} / ${row} / ${followup}`
const legalReloadNotice = ({
  notice,
  row,
  followup,
}: Pick<ReloadAuthorityHistory, `notice` | `row` | `followup`>) =>
  (notice !== `replayed metadata` || row === `unchanged row`) &&
  (notice !== `rejected gap pull` ||
    followup !== `late seed while the reload is held`)
const reloadAuthorityCases: Array<Omit<ReloadAuthorityHistory, `value`>> = [
  ...reloadDemandStates
    .flatMap((demand) =>
      reloadNotices.flatMap((notice) =>
        reloadRowStates.flatMap((row) =>
          reloadFollowups.map((followup) => ({
            demand,
            notice,
            row,
            followup,
          })),
        ),
      ),
    )
    .filter(legalReloadNotice),
  {
    demand: `new demand`,
    notice: `named metadata after an unknown reload`,
    row: `changed row`,
    followup: `late seed`,
  },
  {
    demand: `active`,
    notice: `named metadata after a completed row comparison`,
    row: `changed row`,
    followup: `late seed`,
  },
  {
    demand: `active`,
    notice: `named reload after a local row write`,
    row: `changed row`,
    followup: `late seed`,
  },
]
const reloadAuthorityLaw = `a reload establishes authority separately for each object`

/**
 * Storage proves a source wrote each object that differs from the cache.
 * Unchanged row data still comes from a seed. It can take a new seed or an
 * insert that clears its metadata. A changed row takes neither of those
 * effects. In both paths, changed metadata survives the next hydration seed,
 * including a seed that arrives after acceptance and before publication.
 * A changed clear has the same authority as a changed value.
 * A named row write establishes row authority even when its value is unchanged.
 * Losing the notice does not change that rule when replay names the write.
 * A metadata-only delta writes the named row and collection metadata.
 * A named row write and collection metadata appear together after reload.
 * A named metadata write leaves an earlier unknown row change for the next
 * read that covers the row. That row can still supersede a later seed.
 * A rejected gap pull falls back to a storage read. The triggering notice
 * still supplies the metadata it names for a different, undemanded key.
 * A metadata-only notice preserves an earlier completed row comparison.
 * An ordinary bounded cache read can still leave the row open to a seed.
 * A local row update settles the older gap while keeping the seed metadata
 * that the update leaves alone.
 */
oracleProperty<ReloadAuthorityHistory, unknown>({
  id: `sync-metadata-session.sqlite-reload-object-authority`,
  law: {
    statement: `An unknown reload promotes changed row data and changed metadata independently. A named row write supersedes the earlier row seed even when the value agrees. Detailed replay applies the collection metadata it names. When the gap pull fails, a durable reload recovers missed rows and the triggering notice can still supply metadata for an undemanded key. These rules apply while demand is active and after it retires.`,
    authority: `Sync metadata session decisions D4, D5, D9, D11, D15 and D18.`,
    limits: `One on-demand cached row, a named notice or full reload over real Node SQLite, and a later source insert or DbClient seed. The detailed replay case supplies recorded SQLite deltas through the optional coordinator response. An unrelated hydration seed allows a reload to remain held by an optimistic transaction. A new demand can first read a row after a metadata-only notice.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.resolveStoredRow`,
    `src/persisted.ts#PersistedCollectionRuntime.applyStoredRow`,
    `src/persisted.ts#PersistedCollectionRuntime.recoverFromSeqGapUnsafe`,
  ],
  histories: {
    arbitrary: fc.oneof(
      {
        weight: reloadAuthorityCases.length - 3,
        arbitrary: fc
          .record({
            demand: fc.constantFrom(...reloadDemandStates),
            notice: fc.constantFrom(...reloadNotices),
            row: fc.constantFrom(...reloadRowStates),
            followup: fc.constantFrom(...reloadFollowups),
            value: recoveryValueArbitrary,
          })
          .filter(legalReloadNotice),
      },
      fc.record({
        demand: fc.constant(`new demand` as const),
        notice: fc.constant(`named metadata after an unknown reload` as const),
        row: fc.constant(`changed row` as const),
        followup: fc.constant(`late seed` as const),
        value: recoveryValueArbitrary,
      }),
      fc.record({
        demand: fc.constant(`active` as const),
        notice: fc.constantFrom(
          `named metadata after a completed row comparison` as const,
          `named reload after a local row write` as const,
        ),
        row: fc.constant(`changed row` as const),
        followup: fc.constant(`late seed` as const),
        value: recoveryValueArbitrary,
      }),
    ),
    fixedSeeds: [2_220_050],
    runs: 8,
    states: reloadAuthorityCases.map(reloadAuthorityState),
    constructed: reloadAuthorityCases.map((history) => {
      const state = reloadAuthorityState(history)
      return {
        name: state,
        enters: [state],
        build: ({ value }) => ({ ...history, value }),
      }
    }),
    fixed: [
      {
        name: `a metadata-only reload leaves an unchanged row open to a source insert`,
        history: {
          demand: `active`,
          notice: `unknown`,
          row: `unchanged row`,
          followup: `source insert`,
          value: 0,
        },
      },
      {
        name: `a named write of the cached row keeps its metadata on re-insert`,
        history: {
          demand: `active`,
          notice: `named`,
          row: `unchanged row`,
          followup: `source insert`,
          value: 0,
        },
      },
    ],
  },
  model: ({ notice, row, followup, value }) => {
    const changed = row === `changed row`
    const compared =
      notice === `named metadata after a completed row comparison`
    const localRow = notice.endsWith(`after a local row write`)
    const written =
      notice === `named` ||
      notice === `named row and collection metadata` ||
      notice === `replayed row` ||
      (changed && !compared)
    const held = followup === `late seed while the reload is held`
    const rowAfterReload = localRow
      ? { ...cachedRow, v: { local: value } }
      : compared
        ? { ...cachedRow, v: { peer: value } }
        : changed
          ? { id: 1, v: { peer: value } }
          : cachedRow
    const peerMetadata =
      notice === `unknown metadata clear` ? absentMarker : { peer: value }
    const visibleMetadata = localRow ? { seed: value } : peerMetadata
    const collectionMetadata =
      notice === `replayed metadata` ||
      notice === `named row and collection metadata`
        ? { peer: value }
        : absentMarker
    const clears = !written && followup === `source insert`
    return {
      replayed: notice.startsWith(`replayed`),
      triggeringMetadata:
        notice === `rejected gap pull` ? { trigger: value } : undefined,
      afterReload: {
        row: held ? cachedRow : rowAfterReload,
        metadata: visibleMetadata,
        collectionMetadata,
      },
      appliedBeforeRelease: held
        ? { key: 1, value: cachedRow, metadata: cachedMetadata }
        : undefined,
      afterFollowup: {
        row:
          !written && followup !== `source insert`
            ? { id: 1, v: { seed: value } }
            : rowAfterReload,
        metadata: clears ? absentMarker : visibleMetadata,
        durableMetadata: clears ? absentMarker : peerMetadata,
        collectionMetadata,
      },
    }
  },
  driver: async (history, observe) => {
    const { demand, notice, row, followup, value } = history
    const held = followup === `late seed while the reload is held`
    const clear = notice === `unknown metadata clear`
    const unnamed = notice === `unknown` || clear
    const replayed = notice.startsWith(`replayed`)
    const fallback = notice === `rejected gap pull`
    const pullFailure = { planned: false, thrown: false }
    const metadataOnly = notice === `replayed metadata`
    const hasCollectionMetadata =
      metadataOnly || notice === `named row and collection metadata`
    const unseenRow = notice === `named metadata after an unknown reload`
    const compared =
      notice === `named metadata after a completed row comparison`
    const localRow = notice.endsWith(`after a local row write`)
    const published = compared
      ? { ...cachedRow, v: { peer: value } }
      : row === `changed row`
        ? { id: 1, v: { peer: value } }
        : cachedRow
    const driver = await createSQLiteDriver(persistedPeerOnDemandGrammar, {
      preloadDemand: !metadataOnly && !unseenRow,
      recordRecoveryInputs: false,
      includeReplayDetails: replayed,
      beforePullSince: () => {
        if (!pullFailure.planned) return
        pullFailure.planned = false
        pullFailure.thrown = true
        throw new Error(`the peer could not answer the gap pull`)
      },
    })
    const live = () => {
      const { base, rowMetadata, collection } = driver.observe()
      return {
        row: base[1],
        metadata: rowMetadata[1],
        collectionMetadata: collection[restoreMetadataKey],
      }
    }
    try {
      if (!unnamed) {
        // Establish the peer's stream position before its named write to the
        // test row, so that write is not recovered as unknown authorship.
        await driver.writeThroughPeerCoordinator({
          mutations: [
            unseenRow
              ? { type: `insert`, key: 1, value: published }
              : {
                  type: `insert`,
                  key: 3,
                  value: { id: 3, v: `stream position` },
                },
          ],
        })
      }
      if (metadataOnly) {
        // Give row data to DbClient before starting this receiver's demand.
        // The metadata delta should claim only its named object.
        driver.seed!(1, cachedRow, cachedMetadata)
        await driver.restoreDemand()
      }
      if (!isDeepStrictEqual(live().row, unseenRow ? absentMarker : cachedRow))
        throw new Error(`the source has not read its cached row`)
      if (demand === `retired`) driver.retireDemand()
      if (held) {
        driver.seed!(2, { id: 2, v: `retained seed` }, undefined)
        driver.hold(false, false)
      }
      if (localRow) {
        driver.seed!(1, { ...cachedRow, v: { seed: value } }, { seed: value })
        await driver.peer!(
          1,
          `reload`,
          cachedRow,
          { peer: value },
          false,
          false,
        )
        driver.begin()
        driver.update(1, { id: 1, v: { local: value } }, undefined)
        await driver.commit()
        await driver.writeThroughPeerCoordinator({
          mutations: [{ type: `update`, key: 3, value: { id: 3, v: value } }],
        })
      } else if (!unnamed) {
        // Supply an actual row operation. An equal source re-insert can
        // persist metadata alone, which would not name a row write.
        await driver.writeThroughPeerCoordinator(
          {
            mutations:
              metadataOnly || unseenRow || compared
                ? []
                : [{ type: `insert`, key: 1, value: published }],
            rowMetadataMutations: [
              { type: `set`, key: 1, value: { peer: value } },
            ],
            ...(hasCollectionMetadata
              ? {
                  collectionMetadataMutations: [
                    {
                      type: `set`,
                      key: restoreMetadataKey,
                      value: { peer: value },
                    },
                  ],
                }
              : {}),
          },
          replayed || fallback,
        )
        if (unseenRow) {
          if (live().row !== absentMarker)
            throw new Error(`the metadata notice admitted an undemanded row`)
          await driver.restoreDemand()
        }
        if (compared) {
          // The earlier gap compared the cached row. Hold back the later row
          // notice so only the ordinary bounded read supplies its value.
          driver.retireDemand()
          await driver.writeThroughPeerCoordinator(
            { mutations: [{ type: `update`, key: 1, value: published }] },
            true,
          )
          await driver.restoreDemand({ limit: 1 })
        }
        if (replayed)
          await driver.writeThroughPeerCoordinator({
            mutations: [
              {
                type: `insert`,
                key: 4,
                value: { id: 4, v: `after the missed notice` },
              },
            ],
          })
        if (fallback) {
          pullFailure.planned = true
          await driver.writeThroughPeerCoordinator({
            mutations: [],
            rowMetadataMutations: [
              { type: `set`, key: 2, value: { trigger: value } },
            ],
          })
          if (!pullFailure.thrown)
            throw new Error(`the notice did not trigger gap recovery`)
        }
      } else {
        await driver.peer!(
          1,
          `reload`,
          published,
          clear ? undefined : { peer: value },
          false,
          false,
        )
      }
      const afterReload = live()
      const appliedBeforeRelease = held ? driver.restoredRow() : undefined
      if (followup === `source insert`) {
        driver.begin()
        driver.insert(1, published, undefined)
        await driver.commit()
      } else {
        driver.seed!(1, { id: 1, v: { seed: value } }, { seed: value })
      }
      await driver.settle()
      observe(`reload history`, reloadAuthorityState(history))
      observe(`reload and followup`, {
        replayed: driver.replayedDroppedNotice(),
        triggeringMetadata: fallback
          ? driver.observe().rowMetadata[2]
          : undefined,
        afterReload,
        appliedBeforeRelease,
        afterFollowup: {
          ...live(),
          durableMetadata: driver.storedRowMetadata?.()[1],
        },
      })
    } catch (error) {
      if (!(error instanceof PersistedOperationFailed)) throw error
      observe(`receiving source error`, error.message)
      await driver.stopSource()
    } finally {
      await driver.cleanup()
    }
  },
  check: (_history, trace, expected) => {
    const sourceError = trace.find(
      ({ checkpoint }) => checkpoint === `receiving source error`,
    )
    if (sourceError)
      return violation(
        sourceError.checkpoint,
        `the receiving source did not settle`,
        reloadAuthorityLaw,
        { actual: sourceError.value, expected: undefined },
      )
    const actual = trace.find(
      (entry) => entry.checkpoint === `reload and followup`,
    )?.value
    return isDeepStrictEqual(actual, expected)
      ? pass
      : violation(
          `reload and followup`,
          `row data or metadata had the wrong authority`,
          reloadAuthorityLaw,
          { actual, expected },
        )
  },
  reached: (_history, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `reload history` ? [value as string] : [],
    ),
})
const baselineRecoveryLaw = `recovered row and metadata follow the source commit outcome`
const reloadsDeletedSeed = (mode: BaselineHistory[`mode`]) =>
  mode === `cached peer baseline after reloading a deleted bare seed` ||
  mode === `cached peer baseline after reloading a deleted metadata seed`

oracleProperty<BaselineHistory, unknown>({
  id: `sync-metadata-session.sqlite-baseline-acceptance`,
  law: {
    statement: `A partial source update after a failed read recovers unobserved durable metadata unless the update writes its own metadata. A known cache read keeps a named metadata clear. After the previous run deletes a seed, that seed cannot veto the next run's recovery. A source commit that aborts before core acceptance leaves no recovery metadata behind.`,
    authority: `Sync metadata session decisions D4, D9, D12, D15, D18 and D21, and the glossary's sync run invalidation.`,
    limits: `One on-demand Node SQLite Collection with a cached row outside active demand, one failed subset read, a buffered partial update, and optional prior peer reload, source truncate, or Collection reload after a delete. Cancellation or cleanup can occur in a row-key lookup before acceptance. The receipt comparison precedes later gap recovery.`,
  },
  owns: [`src/persisted.ts#PersistedCollectionRuntime.seedBaselineMetadata`],
  histories: {
    arbitrary: fc.record({
      mode: fc.constantFrom(...baselineRecoveryStates),
      value: recoveryValueArbitrary,
    }),
    fixedSeeds: [2_220_049],
    runs: 8,
    states: baselineRecoveryStates,
    constructed: baselineRecoveryStates.map((mode) => ({
      name: mode,
      enters: [mode],
      build: (input) => ({ ...input, mode }),
    })),
    fixed: [
      {
        name: `recovery after a truncate publishes the durable metadata with the row`,
        history: { mode: `unobserved peer baseline after truncate`, value: 0 },
      },
      {
        name: `an aborted recovery leaves the source metadata absent`,
        history: { mode: `abort before core acceptance`, value: 0 },
      },
      {
        name: `a named metadata clear survives a known cache read`,
        history: {
          mode: `cached baseline after a named metadata clear`,
          value: 0,
        },
      },
    ],
  },
  model: ({ mode, value }) => {
    const cleanup = mode === `cleanup during recovery handoff`
    const abort = cleanup || mode === `abort before core acceptance`
    const fromPeer =
      mode.startsWith(`unobserved peer`) || reloadsDeletedSeed(mode)
    const keepsClear = mode.endsWith(`metadata clear`) && !fromPeer
    const unchangedAbsence =
      mode === `unobserved peer baseline with unchanged metadata absence`
    const seedSuppliesMetadata =
      unchangedAbsence || mode === `cached baseline followed by a late seed`
    const durableMetadata =
      mode === `unobserved peer baseline clears older metadata` ||
      unchangedAbsence ||
      mode === `unobserved peer baseline with a source metadata clear`
        ? absentMarker
        : mode === `unobserved peer baseline with a source metadata set`
          ? { source: value }
          : fromPeer || keepsClear
            ? { peer: value }
            : cachedMetadata
    return {
      row: abort ? absentMarker : { ...cachedRow, v: { update: value } },
      metadata: abort
        ? absentMarker
        : seedSuppliesMetadata
          ? { seed: value }
          : durableMetadata,
      metadataAtReceipt: keepsClear
        ? absentMarker
        : reloadsDeletedSeed(mode)
          ? durableMetadata
          : undefined,
      durableMetadata,
      receipt: abort ? `rejected` : `applied`,
      cleanupError: cleanup ? `AbortError` : undefined,
    }
  },
  driver: async ({ mode, value }, observe) => {
    const controller = new AbortController()
    const cleanup = mode === `cleanup during recovery handoff`
    const localClear = mode === `cached baseline after a local metadata clear`
    const keepsClear =
      localClear || mode === `cached baseline after a named metadata clear`
    const unchangedAbsence =
      mode === `unobserved peer baseline with unchanged metadata absence`
    let armed = false
    let stopping: Promise<void> | undefined
    let cleanupError: string | undefined
    let metadataAtReceipt: unknown
    let rejectedReceipt: { error: unknown } | undefined
    const driver = await createSQLiteDriver(persistedReadUnhydratedGrammar, {
      preloadDemand: false,
      // The earlier no-demand reload reads collection metadata only. This
      // property checks the later row recovery directly.
      recordRecoveryInputs: false,
      sourceCommitController: () =>
        mode === `cached baseline without an abort signal` ? null : controller,
      onReceiptApplied: () => {
        // A later gap recovery can supply new metadata. The receipt
        // observes the metadata from the failed-read baseline itself.
        if (keepsClear || reloadsDeletedSeed(mode))
          metadataAtReceipt = driver.observe().rowMetadata[1]
      },
      onReceiptRejection: (error) => {
        rejectedReceipt = { error }
        if (cleanup)
          cleanupError = error instanceof Error ? error.name : String(error)
      },
      beforeRowKeyLookup: (row) => {
        if (!armed || row.id !== 1) return
        armed = false
        if (cleanup) stopping = driver.stopSource()
        else controller.abort()
      },
    })
    try {
      if (mode === `unobserved peer baseline after truncate`) {
        driver.begin()
        driver.truncate()
        await driver.commit()
      }
      if (
        keepsClear ||
        mode === `unobserved peer baseline after named clear` ||
        mode === `unobserved peer baseline after named set` ||
        mode === `unobserved peer baseline clears older metadata`
      ) {
        // The first commit advances the cached stream position. The second
        // must reach the receiving source as a named metadata-only write.
        await driver.writeThroughPeerCoordinator({
          mutations: [{ type: `insert`, key: 2, value: { id: 2, v: value } }],
        })
        if (localClear) {
          driver.begin()
          driver.rowDelete(1)
          await driver.commit()
        } else {
          const previous = { previousPeer: value }
          await driver.writeThroughPeerCoordinator({
            mutations: [],
            rowMetadataMutations: [{ type: `set`, key: 1, value: previous }],
          })
          if (!isDeepStrictEqual(driver.observe().rowMetadata[1], previous))
            throw new Error(
              `the receiving source missed the named metadata set`,
            )
          if (keepsClear || mode.endsWith(`clear`)) {
            await driver.writeThroughPeerCoordinator({
              mutations: [],
              rowMetadataMutations: [{ type: `delete`, key: 1 }],
            })
          }
        }
        if (
          (keepsClear || mode.endsWith(`clear`)) &&
          driver.observe().rowMetadata[1] !== absentMarker
        )
          throw new Error(`the receiving source missed the metadata clear`)
      }
      if (keepsClear) {
        // A later durable value reaches the recovery read with its notice
        // lost. This run knows only the earlier named clear.
        await driver.writeThroughPeerCoordinator(
          {
            mutations: [],
            rowMetadataMutations: [
              { type: `set`, key: 1, value: { peer: value } },
            ],
          },
          true,
        )
        if (driver.observe().rowMetadata[1] !== absentMarker)
          throw new Error(`the dropped notice reached the receiving source`)
      }
      if (reloadsDeletedSeed(mode)) {
        driver.seed!(
          1,
          cachedRow,
          mode ===
            `cached peer baseline after reloading a deleted metadata seed`
            ? { seed: value }
            : undefined,
        )
        if (!isDeepStrictEqual(driver.observe().base[1], cachedRow))
          throw new Error(`the first run did not accept the seed`)
        driver.begin()
        driver.delete(1)
        await driver.commit()
        if (
          driver.observe().base[1] !== absentMarker ||
          driver.storedRows?.()[1] !== absentMarker
        )
          throw new Error(`the previous run's delete did not settle`)
        await driver.reloadSource()
        await driver.writeThroughPeerCoordinator(
          {
            mutations: [{ type: `insert`, key: 1, value: cachedRow }],
            rowMetadataMutations: [
              { type: `set`, key: 1, value: { peer: value } },
            ],
          },
          true,
        )
        if (
          driver.observe().rowMetadata[1] !== absentMarker ||
          !isDeepStrictEqual(driver.storedRowMetadata?.()[1], { peer: value })
        )
          throw new Error(
            `the new peer row did not stay outside the receiving source`,
          )
      }
      if (mode === `unobserved peer baseline after deleted bare seed`) {
        driver.seed!(1, cachedRow, undefined)
        if (!isDeepStrictEqual(driver.observe().base[1], cachedRow))
          throw new Error(`the Collection did not accept the bare seed`)
        driver.begin()
        driver.delete(1)
        await driver.commit()
      }
      if (mode.startsWith(`unobserved peer`))
        await driver.peer!(
          1,
          `reload`,
          cachedRow,
          mode === `unobserved peer baseline clears older metadata` ||
            unchangedAbsence
            ? undefined
            : { peer: value },
          false,
          false,
        )
      if (driver.observe().base[1] !== absentMarker)
        throw new Error(
          `the failed-read history starts with an already loaded row`,
        )
      driver.hold(false, true, true)
      await driver.flush()
      driver.begin()
      driver.update(1, { id: 1, v: { update: value } }, undefined)
      if (mode === `unobserved peer baseline with a source metadata set`)
        driver.rowSet(1, { source: value })
      if (mode === `unobserved peer baseline with a source metadata clear`)
        driver.rowDelete(1)
      await driver.commit()
      armed = cleanup || mode === `abort before core acceptance`
      try {
        await driver.release()
      } catch (error) {
        if (!rejectedReceipt || rejectedReceipt.error !== error) throw error
        observe(`source receipt error`, String(error))
        await driver.stopSource()
        return
      }
      await stopping
      if (unchangedAbsence || mode.endsWith(`followed by a late seed`))
        driver.seed!(1, { id: 1, v: { seed: value } }, { seed: value })
      await driver.settle()
      const current = driver.observe()
      observe(`recovery mode`, mode)
      observe(`settled recovery`, {
        row: current.base[1],
        metadata: current.rowMetadata[1],
        metadataAtReceipt,
        durableMetadata: driver.storedRowMetadata?.()[1],
        receipt: current.receipts.at(-1),
        cleanupError,
      })
    } finally {
      await driver.cleanup()
    }
  },
  check: ({ mode }, trace, expected) => {
    const receiptError = trace.find(
      ({ checkpoint }) => checkpoint === `source receipt error`,
    )
    if (receiptError)
      return violation(
        receiptError.checkpoint,
        `recovery failed with an unexpected source receipt error`,
        baselineRecoveryLaw,
        { actual: receiptError.value, expected: undefined },
      )
    if (
      !trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `recovery mode` && value === mode,
      )
    )
      return violation(
        `recovery mode`,
        `the requested recovery history did not run`,
        baselineRecoveryLaw,
      )
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `settled recovery`,
    )?.value
    return isDeepStrictEqual(actual, expected)
      ? pass
      : violation(
          `settled recovery`,
          `the row, metadata or receipt disagrees with recovery and acceptance`,
          baselineRecoveryLaw,
          { actual, expected },
        )
  },
  reached: (_plan, trace) =>
    trace
      .filter(({ checkpoint }) => checkpoint === `recovery mode`)
      .map(({ value }) => value as string),
  calibrations: [
    {
      name: `rejects cached metadata left behind by a rejected commit`,
      history: { constructed: `abort before core acceptance` },
      law: baselineRecoveryLaw,
      difference: `the row, metadata or receipt disagrees with recovery and acceptance`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `settled recovery`
            ? {
                ...entry,
                value: {
                  ...(entry.value as Record<string, unknown>),
                  metadata: cachedMetadata,
                },
              }
            : entry,
        ),
    },
  ],
  timeout: 120_000,
})

/**
 * Cleanup ends a sync run. A reload or replay from that run cannot claim a
 * row in the next run. A fresh subset restores a cache seed and a later
 * DbClient seed can supply its row and metadata under D4 and D15.
 */
const noticeRestartStates = [
  `notice completes before cleanup`,
  `notice resumes after restart`,
  `detailed replay resumes after restart`,
] as const
type NoticeRestartHistory = {
  timing: (typeof noticeRestartStates)[number]
  value: number
}
const noticeRestartLaw = `a retired notice cannot take authority in the restarted Collection`

oracleProperty<NoticeRestartHistory, unknown>({
  id: `sync-metadata-session.sqlite-notice-across-restart`,
  law: {
    statement: `An on-demand Collection can hydrate a cached row with a fresh DbClient seed after restarting, even if a reload or replay from its old sync run was waiting to enter the SQLite hydration scope.`,
    authority: `Project glossary, cleanup and restart. Sync metadata session decisions D4, D9, and D15.`,
    limits: `One cached row on Node SQLite, one full reload or one missed notice recovered by a later peer notice and detailed replay, then a cleanup, restart, demand and DbClient seed.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.reloadUnknownWritesUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.recoverFromSeqGapUnsafe`,
  ],
  histories: {
    arbitrary: fc.record({
      timing: fc.constantFrom(...noticeRestartStates),
      value: recoveryValueArbitrary,
    }),
    fixedSeeds: [2_220_047],
    runs: 8,
    states: noticeRestartStates,
    constructed: noticeRestartStates.map((timing) => ({
      name: timing,
      enters: [timing],
      build: (input) => ({ ...input, timing }),
    })),
    fixed: [
      {
        name: `a full reload held before cleanup cannot claim the restarted row`,
        history: { timing: `notice resumes after restart`, value: 0 },
      },
    ],
  },
  model: ({ value }) => ({
    key: 1,
    value: { id: 1, v: { seed: value } },
    metadata: { seed: value },
  }),
  driver: async ({ timing, value }, observe) => {
    const entered = createEventGate()
    const released = createEventGate()
    const replay = timing === `detailed replay resumes after restart`
    let hold = false
    const driver = await createSQLiteDriver(persistedPeerOnDemandGrammar, {
      includeReplayDetails: replay,
      beforeHydrationScope: async () => {
        if (!hold || (replay && !driver.replayedDroppedNotice())) return
        hold = false
        entered.resolve()
        await released.promise
      },
    })
    let notice: Promise<void> | undefined
    try {
      if (replay) {
        await driver.writeThroughPeerCoordinator({
          mutations: [{ type: `insert`, key: 3, value: { id: 3, v: value } }],
        })
        await driver.writeThroughPeerCoordinator(
          {
            mutations: [],
            rowMetadataMutations: [
              { type: `set`, key: 1, value: { peer: value } },
            ],
          },
          true,
        )
      }
      hold = timing !== `notice completes before cleanup`
      notice = replay
        ? driver
            .writeThroughPeerCoordinator({
              mutations: [
                { type: `insert`, key: 4, value: { id: 4, v: value } },
              ],
            })
            .then(() => {})
        : driver.peer!(1, `reload`, cachedRow, { peer: value }, false, false)
      if (hold) {
        await Promise.race([
          entered.promise,
          notice.then(() => {
            throw new Error(`the notice did not wait for its SQLite scope`)
          }),
        ])
        await driver.restartSource()
        released.resolve()
      } else {
        await notice
        await driver.restartSource()
      }
      // Resolve the old work before requesting demand in the new run. The
      // final read judges that run, including when the retired scope aborted.
      await notice.catch(() => {})
      await driver.restoreDemand()
      driver.seed!(1, { id: 1, v: { seed: value } }, { seed: value })
      observe(`restart timing`, timing)
      observe(`hydrated row`, driver.restoredRow())
    } finally {
      released.resolve()
      await notice?.catch(() => {})
      await driver.cleanup()
    }
  },
  check: ({ timing }, trace, expected) => {
    if (
      !trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `restart timing` && value === timing,
      )
    )
      return violation(
        `restart timing`,
        `the requested restart timing did not run`,
        noticeRestartLaw,
      )
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `hydrated row`,
    )?.value
    return isDeepStrictEqual(actual, expected)
      ? pass
      : violation(
          `hydrated row`,
          `the new seed did not supply the cached row and metadata`,
          noticeRestartLaw,
          { actual, expected },
        )
  },
  reached: (_history, trace) =>
    trace
      .filter(({ checkpoint }) => checkpoint === `restart timing`)
      .map(({ value }) => value as string),
  calibrations: [
    {
      name: `rejects the cached row in place of the new seed`,
      history: { constructed: `notice resumes after restart` },
      law: noticeRestartLaw,
      difference: `the new seed did not supply the cached row and metadata`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `hydrated row`
            ? {
                ...entry,
                value: { key: 1, value: cachedRow, metadata: { cached: true } },
              }
            : entry,
        ),
    },
  ],
  timeout: 120_000,
})

/**
 * A peer can write metadata for a key without a row (D11 and D16). A
 * notice that also changes a public row makes the receiver read storage.
 * That row read cannot supply the absent key's metadata. Read the source
 * at the subscriber callback and again after the receiver settles.
 */
const namedMetadataOnReloadLaw = `a named metadata write survives the receiving row reread`
const peerMetadataEdits = [`set`, `clear`] as const
const peerMetadataDemands = [`active`, `retired`] as const
type NamedMetadataReload = {
  demand: (typeof peerMetadataDemands)[number]
  changesRow: boolean
  heldSeed: boolean
  edit: (typeof peerMetadataEdits)[number]
  value: number
}
const namedMetadataReloadState = ({
  demand,
  changesRow,
  edit,
  heldSeed,
}: Omit<NamedMetadataReload, `value`>) =>
  `${demand} / ${edit} / ${changesRow ? `with row reread` : `metadata alone`}${heldSeed ? ` / held seed` : ``}`
const namedMetadataReloadCases = peerMetadataDemands.flatMap((demand) =>
  peerMetadataEdits.flatMap((edit) => [
    { demand, changesRow: false, edit, heldSeed: false },
    { demand, changesRow: true, edit, heldSeed: false },
    { demand, changesRow: true, edit, heldSeed: true },
  ]),
)
oracleProperty<NamedMetadataReload, unknown>({
  id: `sync-metadata-session.sqlite-named-metadata-alongside-row-reload`,
  law: {
    statement: `A named metadata write for an absent key or a held seed reaches the receiving source, even when the same notice requires a reread of a different row. Subscribers see the named metadata with the changed row. A later seed can supply unwritten row data while preserving named metadata.`,
    authority: `Sync metadata session decisions D11 (named writes) and D16 (run-only metadata), and the Collection subscription contract for one commit.`,
    limits: `Node SQLite, one on-demand receiver with active or retired demand and one named set or clear of metadata for an absent key or held hydration seed.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.invalidateFromCommittedTxUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.applyUnreadPeerMetadata`,
    `src/persisted.ts#PersistedCollectionRuntime.applyNamedPeerMetadata`,
    `src/persisted.ts#PersistedCollectionRuntime.replaceCollectionSnapshot`,
  ],
  histories: {
    arbitrary: fc
      .record({
        demand: fc.constantFrom(...peerMetadataDemands),
        changesRow: fc.boolean(),
        heldSeed: fc.boolean(),
        edit: fc.constantFrom(...peerMetadataEdits),
        value: recoveryValueArbitrary,
      })
      .filter(({ heldSeed, changesRow }) => !heldSeed || changesRow),
    fixedSeeds: [2_220_056],
    runs: 8,
    states: namedMetadataReloadCases.map(namedMetadataReloadState),
    constructed: namedMetadataReloadCases.map((input) => {
      const state = namedMetadataReloadState(input)
      return {
        name: state,
        enters: [state],
        build: (history: NamedMetadataReload) => ({ ...history, ...input }),
      }
    }),
  },
  model: ({ changesRow, edit, heldSeed, value }) => {
    const metadata = edit === `set` ? { peer: value } : absentMarker
    return {
      row: changesRow ? { ...cachedRow, v: { peer: value } } : cachedRow,
      metadata,
      subscriber: changesRow ? [metadata] : [],
      afterLateSeed: heldSeed
        ? { row: { id: 2, v: { later: value } }, metadata }
        : undefined,
    }
  },
  driver: async (history, observe) => {
    const { demand, changesRow, edit, heldSeed, value } = history
    const driver = await createSQLiteDriver(persistedPeerOnDemandGrammar, {
      recordRecoveryInputs: false,
    })
    let unsubscribe: (() => void) | undefined
    try {
      await driver.writeThroughPeerCoordinator({
        mutations: [
          {
            type: `insert`,
            key: 3,
            value: { id: 3, v: `stream position` },
          },
        ],
      })
      if (heldSeed) {
        driver.seed!(2, { id: 2, v: { first: value } }, { older: value })
      } else {
        await driver.writeThroughPeerCoordinator({
          mutations: [],
          rowMetadataMutations: [
            { type: `set`, key: 2, value: { older: value } },
          ],
        })
      }
      if (demand === `retired`) driver.retireDemand()
      const row = { ...cachedRow, v: { peer: value } }
      const subscriber: Array<unknown> = []
      unsubscribe = driver.subscribeRows(() => {
        const { base, rowMetadata } = driver.observe()
        if (isDeepStrictEqual(base[1], row)) subscriber.push(rowMetadata[2])
      })
      await driver.writeThroughPeerCoordinator({
        mutations: changesRow
          ? [{ type: `update`, key: 1, value: { id: 1, v: row.v } }]
          : [],
        rowMetadataMutations: [
          edit === `set`
            ? { type: `set`, key: 2, value: { peer: value } }
            : { type: `delete`, key: 2 },
        ],
      })
      const { base, rowMetadata } = driver.observe()
      unsubscribe()
      unsubscribe = undefined
      let afterLateSeed: { row: unknown; metadata: unknown } | undefined
      if (heldSeed) {
        driver.seed!(2, { id: 2, v: { later: value } }, { later: value })
        const later = driver.observe()
        afterLateSeed = { row: later.base[2], metadata: later.rowMetadata[2] }
      }
      observe(`received`, {
        row: base[1],
        metadata: rowMetadata[2],
        subscriber,
        afterLateSeed,
      })
      observe(`route`, namedMetadataReloadState(history))
    } finally {
      unsubscribe?.()
      await driver.cleanup()
    }
  },
  check: (_history, trace, expected) => {
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `received`,
    )?.value
    return isDeepStrictEqual(actual, expected)
      ? pass
      : violation(
          `received`,
          `the receiving source lost the named metadata at publication or after settling`,
          namedMetadataOnReloadLaw,
          { actual, expected },
        )
  },
  reached: (_history, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `route` ? [value as string] : [],
    ),
})

/**
 * D11 orders each source write to a row and its metadata. A deletion clears
 * earlier metadata. A later explicit set still belongs to the current sync
 * run, even after the row disappears (D16). Only metadata on a durable row
 * returns after restart. Compare the real local-mutation notice and SQLite
 * replay with the receiving Collection's publication and restored state.
 */
const peerMetadataOrderLaw = `peer delivery preserves the order of row and metadata writes`
const orderedPeerMetadataCuts = [
  `local mutations set then delete`,
  `committed transaction set then delete`,
  `committed transaction delete then set`,
  `local mutations keep the written row`,
  `local mutations recreate the deleted row`,
] as const
type OrderedPeerMetadata = {
  cut: (typeof orderedPeerMetadataCuts)[number]
  value: number
}
oracleProperty<OrderedPeerMetadata, unknown>({
  id: `sync-metadata-session.sqlite-ordered-peer-metadata`,
  law: {
    statement: `A peer's row delete clears earlier metadata, and an explicit set after the delete is visible only in the current sync run. A metadata write on a retained row also survives restart. Live delivery and detailed SQLite replay preserve the same effective metadata writes.`,
    authority: `Sync metadata session decisions D11 (last source write) and D16 (run-only metadata), and the Collection subscription contract for one publication.`,
    limits: `Two native SQLite-backed on-demand Collections, one same-key delete or update batch, a live notice, detailed storage replay, and a restart. No leader change or browser storage claims beyond this driver.`,
  },
  owns: [
    `src/broadcast-coordinator.ts#BroadcastCollectionCoordinator.applyLocalMutationsOnce`,
    `src/persisted.ts#getPersistedTxRowMetadataMutations`,
  ],
  histories: {
    arbitrary: fc.record({
      cut: fc.constantFrom(...orderedPeerMetadataCuts),
      value: recoveryValueArbitrary,
    }),
    fixedSeeds: [2_220_066],
    runs: 8,
    states: orderedPeerMetadataCuts,
    constructed: orderedPeerMetadataCuts.map((cut) => ({
      name: cut,
      enters: [cut],
      build: (history: OrderedPeerMetadata) => ({ ...history, cut }),
    })),
  },
  model: ({ cut, value }) => {
    const keepsRow =
      cut === `local mutations keep the written row` ||
      cut === `local mutations recreate the deleted row`
    const local = cut.startsWith(`local mutations`)
    const hasMetadata =
      keepsRow || cut === `committed transaction delete then set`
    // A retained row keeps the cached fields of a partial update. An
    // earlier delete removes those fields before a later update.
    const row =
      cut === `local mutations keep the written row`
        ? { ...cachedRow, v: { after: value } }
        : keepsRow
          ? { id: 1, v: { after: value } }
          : absentMarker
    const writtenMetadata = { written: value }
    const metadata = hasMetadata ? writtenMetadata : absentMarker
    const durableMetadata = keepsRow ? writtenMetadata : absentMarker
    const effectiveWrites = hasMetadata
      ? [{ type: `set`, key: 1, value: writtenMetadata }]
      : []
    return {
      publication: [{ row, metadata }],
      live: { row, metadata },
      restart: { row, metadata: durableMetadata },
      durable: { row, metadata: durableMetadata },
      transport: {
        notice: local ? effectiveWrites : undefined,
        replay: effectiveWrites,
      },
    }
  },
  driver: async ({ cut, value }, observe) => {
    const driver = await createSQLiteDriver(persistedPeerOnDemandGrammar, {
      recordRecoveryInputs: false,
    })
    const read = () => {
      const { base, rowMetadata } = driver.observe()
      return { row: base[1], metadata: rowMetadata[1] }
    }
    let unsubscribe: (() => void) | undefined
    try {
      // Deliver the initial stream position before the tested write. A
      // missed-prefix snapshot would lose otherwise known run-only metadata.
      await driver.writeThroughPeerCoordinator({
        mutations: [
          { type: `insert`, key: 3, value: { id: 3, v: `stream position` } },
        ],
      })
      const publication: Array<ReturnType<typeof read>> = []
      unsubscribe = driver.subscribeRows(() => publication.push(read()))

      const update = {
        type: `update` as const,
        key: 1,
        value: { id: 1, v: { after: value } },
        metadata: { written: value },
        metadataChanged: true,
      }
      const remove = { type: `delete` as const, key: 1, value: cachedRow }
      const writeMutation = { ...update, mutationId: `write-metadata` }
      const deleteMutation = { ...remove, mutationId: `delete-row` }
      const transport = cut.startsWith(`local mutations`)
        ? await driver.writeThroughPeerLocalMutations(
            cut === `local mutations set then delete`
              ? [writeMutation, deleteMutation]
              : cut === `local mutations recreate the deleted row`
                ? [deleteMutation, writeMutation]
                : [writeMutation],
          )
        : {
            notice: undefined,
            replay: await driver.writeThroughPeerCoordinator(
              cut === `committed transaction set then delete`
                ? { mutations: [update, remove] }
                : {
                    mutations: [remove],
                    rowMetadataMutations: [
                      { type: `set`, key: 1, value: update.metadata },
                    ],
                  },
            ),
          }
      const live = read()
      const durable = {
        row: driver.storedRows?.()[1],
        metadata: driver.storedRowMetadata?.()[1],
      }
      unsubscribe()
      unsubscribe = undefined
      await driver.restartSource()
      await driver.restoreDemand()
      observe(`ordered peer metadata`, {
        publication,
        live,
        durable,
        restart: read(),
        transport,
      })
      observe(`delivered peer route`, cut)
    } finally {
      unsubscribe?.()
      await driver.cleanup()
    }
  },
  check: (_history, trace, expected) => {
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `ordered peer metadata`,
    )?.value
    return isDeepStrictEqual(actual, expected)
      ? pass
      : violation(
          `ordered peer metadata`,
          `live delivery or durable replay changed the effective metadata write`,
          peerMetadataOrderLaw,
          { actual, expected },
        )
  },
  reached: (_history, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `delivered peer route` ? [value as string] : [],
    ),
})

// A source can reload its Collection while interpreting a row key. The
// retiring SQLite read cannot use controls from the replacement sync run.
const nativeReadRetirementActions = [`cleanup`, `reload`] as const
const retiringNativeReads = [
  `bounded demand`,
  `peer read with demand`,
  `peer read after demand retires`,
] as const
type NativeReadRetirement = {
  action: (typeof nativeReadRetirementActions)[number]
  read: (typeof retiringNativeReads)[number]
  value: number
}
const nativeReadRetirementState = ({
  action,
  read,
}: Omit<NativeReadRetirement, `value`>) =>
  read === `bounded demand` ? action : read
const nativeReadRetirementCuts = [
  ...nativeReadRetirementActions.map((action) => ({
    action,
    read: `bounded demand` as const,
  })),
  { action: `reload` as const, read: `peer read with demand` as const },
  {
    action: `reload` as const,
    read: `peer read after demand retires` as const,
  },
]
const nativeReadRetirementLaw = `a retiring SQLite read leaves the replacement run usable`

oracleProperty<NativeReadRetirement, unknown>({
  id: `sync-metadata-session.sqlite-retirement-during-metadata-read`,
  law: {
    statement: `Cleanup or reload during a row-key callback retires the pending storage application. The old storage scope and the new sync run settle without a provider error.`,
    authority: `Project glossary, cleanup and reload invalidate the old sync run.`,
    limits: `One real Node SQLite on-demand Collection and a reentrant row-key callback during a bounded cache read or a peer reread carrying collection metadata.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.applyStoredRow`,
    `src/persisted.ts#PersistedCollectionRuntime.applyRowsToCollection`,
    `src/persisted.ts#PersistedCollectionRuntime.replaceCollectionSnapshot`,
  ],
  histories: {
    arbitrary: fc
      .record({
        action: fc.constantFrom(...nativeReadRetirementActions),
        read: fc.constantFrom(...retiringNativeReads),
        value: recoveryValueArbitrary,
      })
      .filter(
        ({ action, read }) => read === `bounded demand` || action === `reload`,
      ),
    fixedSeeds: [2_220_063],
    runs: 8,
    states: nativeReadRetirementCuts.map(nativeReadRetirementState),
    constructed: nativeReadRetirementCuts.map((cut) => ({
      name: nativeReadRetirementState(cut),
      enters: [nativeReadRetirementState(cut)],
      build: (history: NativeReadRetirement) => ({ ...history, ...cut }),
    })),
  },
  model: () => ({ scope: `retired`, restart: `ready`, row: undefined }),
  driver: async ({ action, read, value }, observe) => {
    const scopeSettled = createEventGate()
    let scope: string | undefined
    let armed = false
    let retirement: Promise<void> | undefined
    const driver = await createSQLiteDriver(persistedPeerOnDemandGrammar, {
      preloadDemand: read !== `bounded demand`,
      recordRecoveryInputs: false,
      afterHydrationScope: (error) => {
        if (!retirement || scope !== undefined) return
        scope = error instanceof Error ? error.name : `retired`
        scopeSettled.resolve()
      },
      beforeRowKeyLookup: (row) => {
        if (!armed || row.id !== 1) return
        armed = false
        retirement =
          action === `reload` ? driver.reloadSource() : driver.stopSource()
        void retirement.catch(() => {})
      },
    })
    const settled = (promise: Promise<void>, success: string) =>
      promise.then(
        () => success,
        (error: unknown) => (error instanceof Error ? error.name : `rejected`),
      )
    try {
      if (read === `bounded demand`) {
        await driver.peer!(
          1,
          `reload`,
          cachedRow,
          { version: value },
          false,
          false,
        )
        armed = true
        await driver.restoreDemand({ limit: 1 }).catch(() => {})
      } else {
        await driver.writeThroughPeerCoordinator({
          mutations: [
            { type: `insert`, key: 3, value: { id: 3, v: `stream position` } },
          ],
        })
        if (read === `peer read after demand retires`) driver.retireDemand()
        armed = true
        await driver
          .writeThroughPeerCoordinator({
            mutations: [
              {
                type: `update`,
                key: 1,
                value: { id: 1, v: { version: value } },
              },
            ],
            collectionMetadataMutations: [
              {
                type: `set`,
                key: restoreMetadataKey,
                value: { retired: value },
              },
            ],
          })
          .catch(() => {})
      }
      if (!retirement) throw new Error(`the storage read did not retire`)
      await scopeSettled.promise
      const restart = await settled(retirement, `ready`)
      if (action === `cleanup`) await driver.restartSource()
      observe(`native retirement`, nativeReadRetirementState({ action, read }))
      observe(`native scope and reload`, {
        scope,
        restart,
        row: read === `bounded demand` ? driver.restoredRow() : undefined,
      })
    } finally {
      await driver.cleanup()
    }
  },
  reached: (_, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `native retirement` ? [value as string] : [],
    ),
  check: (_, trace, expected) => {
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `native scope and reload`,
    )?.value
    return isDeepStrictEqual(actual, expected)
      ? pass
      : violation(
          `native scope and reload`,
          `retiring the read failed a live receipt`,
          nativeReadRetirementLaw,
          { actual, expected },
        )
  },
})
