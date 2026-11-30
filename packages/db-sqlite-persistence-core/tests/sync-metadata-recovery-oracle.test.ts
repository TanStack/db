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
  `cached baseline followed by a late seed`,
  `cached baseline after a named metadata clear`,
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
] as const
const reloadFollowups = [
  `source insert`,
  `late seed`,
  `late seed while the reload is held`,
] as const
type ReloadAuthorityHistory = {
  demand: (typeof reloadDemandStates)[number] | `new demand`
  notice:
    (typeof reloadNotices)[number] | `named metadata after an unknown reload`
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
const reloadAuthorityCases: Array<Omit<ReloadAuthorityHistory, `value`>> = [
  ...reloadDemandStates.flatMap((demand) =>
    reloadNotices.flatMap((notice) =>
      reloadRowStates
        .filter(
          (row) => notice !== `replayed metadata` || row === `unchanged row`,
        )
        .flatMap((row) =>
          reloadFollowups.map((followup) => ({
            demand,
            notice,
            row,
            followup,
          })),
        ),
    ),
  ),
  {
    demand: `new demand`,
    notice: `named metadata after an unknown reload`,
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
 */
oracleProperty<ReloadAuthorityHistory, unknown>({
  id: `sync-metadata-session.sqlite-reload-object-authority`,
  law: {
    statement: `An unknown reload promotes changed row data and changed metadata independently. A named row write supersedes the earlier row seed even when the value agrees. Detailed replay applies the collection metadata it names. These rules apply while demand is active and after it retires.`,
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
        weight: reloadAuthorityCases.length - 1,
        arbitrary: fc
          .record({
            demand: fc.constantFrom(...reloadDemandStates),
            notice: fc.constantFrom(...reloadNotices),
            row: fc.constantFrom(...reloadRowStates),
            followup: fc.constantFrom(...reloadFollowups),
            value: recoveryValueArbitrary,
          })
          .filter(
            ({ notice, row }) =>
              notice !== `replayed metadata` || row === `unchanged row`,
          ),
      },
      fc.record({
        demand: fc.constant(`new demand` as const),
        notice: fc.constant(`named metadata after an unknown reload` as const),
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
    const written =
      notice === `named` ||
      notice === `named row and collection metadata` ||
      notice === `replayed row` ||
      changed
    const held = followup === `late seed while the reload is held`
    const rowAfterReload = changed ? { id: 1, v: { peer: value } } : cachedRow
    const peerMetadata =
      notice === `unknown metadata clear` ? absentMarker : { peer: value }
    const collectionMetadata =
      notice === `replayed metadata` ||
      notice === `named row and collection metadata`
        ? { peer: value }
        : absentMarker
    const clears = !written && followup === `source insert`
    return {
      replayed: notice.startsWith(`replayed`),
      afterReload: {
        row: held ? cachedRow : rowAfterReload,
        metadata: peerMetadata,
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
        metadata: clears ? absentMarker : peerMetadata,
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
    const metadataOnly = notice === `replayed metadata`
    const hasCollectionMetadata =
      metadataOnly || notice === `named row and collection metadata`
    const unseenRow = notice === `named metadata after an unknown reload`
    const published =
      row === `changed row` ? { id: 1, v: { peer: value } } : cachedRow
    const driver = await createSQLiteDriver(persistedPeerOnDemandGrammar, {
      preloadDemand: !metadataOnly && !unseenRow,
      recordRecoveryInputs: false,
      includeReplayDetails: replayed,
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
      if (!unnamed) {
        // Supply an actual row operation. An equal source re-insert can
        // persist metadata alone, which would not name a row write.
        await driver.writeThroughPeerCoordinator(
          {
            mutations:
              metadataOnly || unseenRow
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
          replayed,
        )
        if (unseenRow) {
          if (live().row !== absentMarker)
            throw new Error(`the metadata notice admitted an undemanded row`)
          await driver.restoreDemand()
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

oracleProperty<BaselineHistory, unknown>({
  id: `sync-metadata-session.sqlite-baseline-acceptance`,
  law: {
    statement: `A partial source update after a failed read recovers unobserved durable metadata unless the update writes its own metadata. A known cache read keeps a named metadata clear. A source commit that aborts before core acceptance leaves no recovery metadata behind.`,
    authority: `Sync metadata session decisions D4, D9, D12, D15, D18 and D21, and the glossary's sync run invalidation.`,
    limits: `One on-demand Node SQLite Collection with a cached row outside active demand, one failed subset read, a buffered partial update, and optional prior peer reload or source truncate. Cancellation or cleanup can occur in a row-key lookup before acceptance. The clear is compared at the receipt, before a later unknown reload supplies new evidence.`,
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
    const fromPeer = mode.startsWith(`unobserved peer`)
    const keepsClear = mode === `cached baseline after a named metadata clear`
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
      metadataAtReceipt: keepsClear ? absentMarker : undefined,
      durableMetadata,
      receipt: abort ? `rejected` : `applied`,
      cleanupError: cleanup ? `AbortError` : undefined,
    }
  },
  driver: async ({ mode, value }, observe) => {
    const controller = new AbortController()
    const cleanup = mode === `cleanup during recovery handoff`
    const keepsClear = mode === `cached baseline after a named metadata clear`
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
      sourceCommitController: () => controller,
      onReceiptApplied: () => {
        // The next unknown notice can supply a new value after this receipt.
        if (keepsClear) metadataAtReceipt = driver.observe().rowMetadata[1]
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
        const previous = { previousPeer: value }
        await driver.writeThroughPeerCoordinator({
          mutations: [],
          rowMetadataMutations: [{ type: `set`, key: 1, value: previous }],
        })
        if (!isDeepStrictEqual(driver.observe().rowMetadata[1], previous))
          throw new Error(`the receiving source missed the named metadata set`)
        if (keepsClear || mode.endsWith(`clear`)) {
          await driver.writeThroughPeerCoordinator({
            mutations: [],
            rowMetadataMutations: [{ type: `delete`, key: 1 }],
          })
          if (driver.observe().rowMetadata[1] !== absentMarker)
            throw new Error(
              `the receiving source missed the named metadata clear`,
            )
        }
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
