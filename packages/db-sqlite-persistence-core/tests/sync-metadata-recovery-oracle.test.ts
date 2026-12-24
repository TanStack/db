// @vitest-environment node
/**
 * This oracle owns how sync metadata survives recovery on SQLite-backed
 * persisted Collections: held or failed recoveries, reloads, restarts, peer
 * notices and gaps, checked on source reads, subscriber changes, and durable
 * metadata at each cut. It owns `src/persisted.ts`,
 * `src/sqlite-core-adapter.ts`, and
 * `src/broadcast-coordinator.ts#BroadcastCollectionCoordinator.applyLocalMutationsOnce`.
 *
 * ```ts
 * commit() with its recovery held, then client.hydrate(...), a peer source's commit(), or collection.cleanup() // → reads and durable metadata equal the session model at every cut
 * write({ type: 'update', value: partial }) after a failed read        // → recovers unobserved durable metadata, unless the update writes its own
 * a peer coordinator commit that names a row metadata write            // → subscribers see the named metadata with the changed row
 * a peer coordinator commit that deletes a row, then sets its metadata // → earlier metadata cleared; the set is visible only in this sync run
 * collection.cleanup() during a row-key callback                       // → the pending storage application retires; both runs settle without a provider error
 * ```
 *
 * Seven more oracles follow the first, each with its own comment: unknown
 * reloads and named row writes, baseline acceptance after a failed read,
 * notices across a restart, named metadata beside a row reload, ordered peer
 * metadata, a named gap trigger, and retirement during a metadata read. Each
 * drives real `node:sqlite` through the session oracle's SQLite driver and
 * compares with the session or recovery model in `packages/db/tests`.
 */
import { isDeepStrictEqual } from 'node:util'
import { fc } from '@fast-check/vitest'
import {
  differs,
  oracleProperty,
  pass,
  violation,
} from '../../db/tests/oracle-property'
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
import { BrowserCollectionCoordinator } from '../../browser-db-sqlite-persistence/src/browser-coordinator'
import { createSQLiteDriver } from './sync-metadata-session-sqlite-driver'
import {
  PersistedOperationFailed,
  createSQLiteRecoveryDriver,
  restoreMetadataKey,
} from './sync-metadata-session-sqlite-recovery-driver'
import { createEventGate } from './persisted-support'
import type { Observation } from '../../db/tests/oracle-property'
import type { RecoverySchedule } from '../../db/tests/sync-metadata-recovery-oracle'

/**
 * The coordinator's gap reply (`rpc:pullSince:res`) names the changed and
 * deleted keys, and its replay `deltas` are optional. The browser coordinator
 * forwards the deltas that SQLite records, so a real reply is detailed. A
 * history that needs the keys-only reply form sets this switch: the receiver
 * then gets the same SQLite reply without its optional deltas, which is the
 * form a coordinator that does not forward replay sends.
 */
let omitReplayDeltas = false
const forwardPullSince = BrowserCollectionCoordinator.prototype.pullSince
BrowserCollectionCoordinator.prototype.pullSince = async function (
  this: BrowserCollectionCoordinator,
  ...args: Parameters<BrowserCollectionCoordinator[`pullSince`]>
) {
  const response = await forwardPullSince.apply(this, args)
  if (!omitReplayDeltas || !response.ok || response.requiresFullReload)
    return response
  const { deltas: _omitted, ...keysOnly } = response
  return keysOnly
}

/**
 * Row metadata exists only with its row (decision 23): `metadata.row.set`
 * throws for a missing row, and a receiving tab applies a peer's row metadata
 * only to rows it holds. A history that names metadata for a second key
 * first has a peer write this row, which the receiver holds.
 */
const secondRow = { id: 2, v: `second row` }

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

// Any changed row exceeds this configured journal limit. SQLite returns an
// unnamed recovery response, so the model's D15 premise still holds when
// production can skip an exact local journal echo.
const createRecoveryDriver = () =>
  createSQLiteDriver(persistedPeerOnDemandGrammar, undefined, 0)
type RecoveryHostDriver = Awaited<ReturnType<typeof createRecoveryDriver>>

/**
 * Runs the plan's schedules in order and observes each one. A calibration
 * passes `stopAfter` and a wrong host for one schedule: the run stops after
 * that schedule, so the first failure the check sees is that schedule's.
 */
async function observeSchedules(
  batch: ReadonlyArray<RecoverySchedule>,
  observe: (checkpoint: string, value: unknown) => void,
  createFor: (
    schedule: RecoverySchedule,
    index: number,
  ) => Promise<RecoveryHostDriver> = createRecoveryDriver,
  stopAfter = batch.length - 1,
) {
  for (const [index, schedule] of batch.entries()) {
    if (index > stopAfter) return
    let run: ScheduleRun
    try {
      const outcome = await runRecoverySchedule(schedule, () =>
        createFor(schedule, index),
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
}

/**
 * Wrong hosts for the calibrations. Each reports a wrong row-1 metadata value
 * only inside the window that one cut owns, so the check can reject it only
 * if that cut compares source reads there: while the recovery is held at its
 * boundary (before application), or after cleanup has started (where the
 * expected reads are those of an empty sync run).
 */
const misreportRowMetadata = (
  actual: ReturnType<RecoveryHostDriver[`observe`]>,
  value: string,
) => ({
  ...actual,
  rowMetadata: { ...actual.rowMetadata, 1: { corrupt: value } },
})
async function misreportWhileHeld(): Promise<RecoveryHostDriver> {
  const driver = await createRecoveryDriver()
  const hold = driver.holdRecovery
  const observe = driver.observe
  let holding = false
  return Object.assign(driver, {
    holdRecovery: (phase: RecoverySchedule[`phase`]) => {
      const gate = hold(phase)
      return {
        reached: gate.reached.then(() => {
          holding = true
        }),
        release: () => {
          holding = false
          gate.release()
        },
      }
    },
    observe: () =>
      holding
        ? misreportRowMetadata(observe(), `before application`)
        : observe(),
  })
}
async function misreportAfterCleanup(): Promise<RecoveryHostDriver> {
  const driver = await createRecoveryDriver()
  const stop = driver.stopSource
  const observe = driver.observe
  let ended = false
  return Object.assign(driver, {
    stopSource: () => {
      const pending = stop()
      ended = true
      return pending
    },
    observe: () =>
      ended ? misreportRowMetadata(observe(), `stale recovery`) : observe(),
  })
}
const scheduleIndex = (selected: Omit<RecoverySchedule, `value`>) =>
  recoverySchedulesOf(0).findIndex(
    (schedule) =>
      schedule.phase === selected.phase &&
      schedule.interruption === selected.interruption &&
      schedule.bare === selected.bare,
  )
const wrongScheduleCalibrations = recoveryPhases.flatMap((phase) => [
  {
    name: `wrong source metadata while the recovery is held at ${phase}`,
    selected: { phase, interruption: `seed`, bare: false } as const,
    difference: `held ${phase}: `,
    create: misreportWhileHeld,
  },
  {
    name: `stale source metadata after cleanup interrupts ${phase}`,
    selected: { phase, interruption: `cleanup`, bare: true } as const,
    difference: `cleanup started during ${phase}: `,
    create: misreportAfterCleanup,
  },
])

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
  driver: (batch, observe) => observeSchedules(batch, observe),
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
    // The held cut compares source reads before application, and the
    // cleanup cut compares stale reads with an empty sync run. A wrong value
    // that exists only inside one of those windows must fail at that cut.
    ...wrongScheduleCalibrations.map(
      ({ name, selected, difference, create }) => {
        const target = scheduleIndex(selected)
        return {
          name,
          history: { constructed: `every recovery schedule` },
          law: `recovery preserves the session model's reads and metadata`,
          difference,
          driver: (
            batch: Array<RecoverySchedule>,
            observe: (checkpoint: string, value: unknown) => void,
          ) =>
            observeSchedules(
              batch,
              observe,
              (_schedule, index) =>
                index === target ? create() : createRecoveryDriver(),
              target,
            ),
        }
      },
    ),
  ],
  timeout: 120_000,
})

/**
 * The row and baseline metadata enter core with the recovered partial update.
 * Under D15 a newer stored row that this run has not seen supplies its
 * metadata after an unknown notice. A known cache read keeps a named clear
 * (D18). Under D21, an update that aborts before handoff contributes neither
 * the row nor its recovery metadata to the source's next read.
 *
 * Row 1 stays outside this tab's view until the recovery loads it. A peer's
 * named metadata write of row 1 therefore lands on the stored row, and this
 * tab reads no metadata for row 1 until it loads the row (D23, and the
 * maintainer decision of 2026-12-10). The histories check that premise in
 * storage before the failed read.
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
 * still supplies the metadata it names for a different row. Under decision
 * 23 that row exists and this tab holds it: the peer delivered it with its
 * stream position.
 * A metadata-only notice preserves an earlier completed row comparison.
 * An ordinary bounded cache read can still leave the row open to a seed.
 * A local row update settles the older gap while keeping the seed metadata
 * that the update leaves alone.
 */
oracleProperty<ReloadAuthorityHistory, unknown>({
  id: `sync-metadata-session.sqlite-reload-object-authority`,
  law: {
    statement: `An unknown reload promotes changed row data and changed metadata independently. A named row write supersedes the earlier row seed even when the value agrees. Detailed replay applies the collection metadata it names. When the gap pull fails, a durable reload recovers missed rows and the triggering notice still supplies the metadata it names for a second row this tab holds. These rules apply while demand is active and after it retires.`,
    authority: `Sync metadata session decisions D4 (a hydration seed is older than every source write, so it never supersedes one), D5 (a source insert names the whole row, and an insert equal to a row only a seed supplied is an insert), D9 (cached rows are seeds, and an equal re-insert keeps metadata), D11 (a peer's write in this run is a source write, and the last source write wins), D15 (when this tab cannot tell what a source wrote, a stored row or metadata that differs from what it holds was written and an unchanged seed stays one), D18 (after notices that name their keys, metadata no source wrote in this run stays as this tab shows it) and D23 (row metadata exists only with its row, so the triggering notice names metadata for a row the peer wrote and this tab holds, and a receiving tab applies a peer's row metadata only to rows it holds).`,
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
    const driver = await createSQLiteRecoveryDriver(
      persistedPeerOnDemandGrammar,
      {
        preloadDemand: !metadataOnly && !unseenRow,
        recordRecoveryInputs: false,
        includeReplayDetails: replayed,
        beforePullSince: () => {
          if (!pullFailure.planned) return
          pullFailure.planned = false
          pullFailure.thrown = true
          throw new Error(`the peer could not answer the gap pull`)
        },
      },
    )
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
            // The triggering notice of the rejected pull names metadata for
            // row 2, so the receiver holds that row before demand retires.
            ...(fallback
              ? [{ type: `insert` as const, key: 2, value: secondRow }]
              : []),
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
    authority: `Sync metadata session decisions D4 (a hydration seed is older than every source write), D9 (cached rows are seeds), D12 (a source transaction may stay open across a storage read, and the last write for a key wins), D15 (when this tab cannot tell what a source wrote, a stored row or metadata that differs from what it holds was written), D18 (after notices that name their keys, metadata no source wrote in this run stays as this tab shows it), D21 (a persisted Collection accepts a source transaction when it hands it to core, so an abort before then abandons it) and D23 (row metadata exists only with its row, and a receiving tab applies a peer's row metadata only to rows it holds), the maintainer decision of 2026-12-10 (a tab reads no metadata for a row it lacks in its view), and the glossary's sync run invalidation.`,
    limits: `One on-demand Node SQLite Collection with a cached row outside active demand, one failed subset read, a buffered partial update, and optional prior peer reload, source truncate, or Collection reload after a delete. Cancellation or cleanup can occur in a row-key lookup before acceptance. The receipt comparison precedes later gap recovery. The two clear histories expect the clear this tab knows at the recovered read, before gap recovery reveals the later durable value; decision 23 says a row this tab does not hold gets its metadata from storage when loaded, so whether the known clear or storage governs that read is open for a maintainer decision.`,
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
    const driver = await createSQLiteRecoveryDriver(
      persistedReadUnhydratedGrammar,
      {
        preloadDemand: false,
        // The earlier no-demand reload reads collection metadata only. This
        // property checks the later row recovery directly.
        recordRecoveryInputs: false,
        sourceCommitController: () =>
          mode === `cached baseline without an abort signal`
            ? null
            : controller,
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
      },
    )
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
        // reaches the receiving source as a named metadata-only write of the
        // stored row 1, which this tab does not hold: the write lands in
        // storage, and this tab reads no metadata for row 1 (D23, and the
        // maintainer decision of 2026-12-10).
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
          if (
            !isDeepStrictEqual(driver.storedRowMetadata?.()[1], previous) ||
            driver.observe().rowMetadata[1] !== absentMarker
          )
            throw new Error(
              `the named metadata set did not land on the stored row alone`,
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
          (driver.storedRowMetadata?.()[1] !== absentMarker ||
            driver.observe().rowMetadata[1] !== absentMarker)
        )
          throw new Error(`the metadata clear did not reach the stored row`)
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
 * DbClient seed can supply its row and metadata under D4 and D15. A delayed
 * notice can also echo this Collection's own commit after cleanup. That
 * commit wrote metadata on the cached row, which is durable with the row
 * (D23). The restarted run holds no row before its first demand, so it reads
 * no metadata for the row and the echo gives it none (D23, and the
 * maintainer decision of 2026-12-10). Its first demand loads the row with the
 * metadata stored on it.
 */
const noticeRestartStates = [
  `notice completes before cleanup`,
  `notice resumes after restart`,
  `detailed replay resumes after restart`,
  `own notice arrives after restart`,
] as const
type NoticeRestartHistory = {
  timing: (typeof noticeRestartStates)[number]
  value: number
}
const noticeRestartLaw = `a retired notice cannot take authority in the restarted Collection`

oracleProperty<
  NoticeRestartHistory,
  {
    hydratedRow: unknown
    ownMetadata?: {
      beforeCleanup: unknown
      durableBeforeCleanup: unknown
      afterCleanup: unknown
      afterNotice: unknown
      durableAfterNotice: unknown
      afterDemand: unknown
    }
  }
>({
  id: `sync-metadata-session.sqlite-notice-across-restart`,
  law: {
    statement: `An on-demand Collection can hydrate a cached row with a fresh DbClient seed after restarting, even if a reload or replay from its old sync run was waiting to enter the SQLite hydration scope. A delayed notice that echoes the Collection's own metadata write from its old sync run gives the restarted Collection no metadata for a row it does not hold; the write stays durable with its row, and the first demand reads it from storage.`,
    authority: `Project glossary, cleanup and restart. Sync metadata session decisions D4 (a hydration seed is older than every source write), D9 (cached rows are seeds, and a later DbClient seed replaces them), D15 (when this tab cannot tell what a source wrote, only a stored row that differs from the one it holds counts as written) and D23 (row metadata exists only with its row; a receiving tab applies a peer's row metadata only to rows it holds, and a row it does not hold gets its metadata from storage when it is loaded; decision 16's run-only metadata no longer exists), and the maintainer decision of 2026-12-10 (a tab reads no metadata for a row it lacks in its view).`,
    limits: `Node SQLite, one cached row, and a full reload, detailed replay, or delayed delivery of the Collection's own notice. Reload and replay histories check the next demand and hydration seed. The delayed source notice checks live and durable metadata of the cached row across cleanup and delivery, and then the new run's first demand. The restarted run's startup read already covers the echo's position, so the echo arrives as a late notice and needs no gap reply; a gap reply, if one answered it, would omit its optional replay deltas, so the echo's detailed replay is outside it.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.reloadUnknownWritesUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.recoverFromSeqGapUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.createPersistedTxFromOperations`,
    `src/persisted.ts#PersistedCollectionRuntime.advanceLifecycle`,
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
  model: ({ timing, value }) => ({
    hydratedRow:
      timing === `own notice arrives after restart`
        ? undefined
        : {
            key: 1,
            value: { id: 1, v: { seed: value } },
            metadata: { seed: value },
          },
    ownMetadata:
      timing === `own notice arrives after restart`
        ? {
            beforeCleanup: { oldRun: value },
            durableBeforeCleanup: { oldRun: value },
            afterCleanup: absentMarker,
            afterNotice: absentMarker,
            durableAfterNotice: { oldRun: value },
            afterDemand: { oldRun: value },
          }
        : undefined,
  }),
  driver: async ({ timing, value }, observe) => {
    const entered = createEventGate()
    const released = createEventGate()
    const replay = timing === `detailed replay resumes after restart`
    const ownNotice = timing === `own notice arrives after restart`
    let hold = false
    const driver = await createSQLiteRecoveryDriver(
      persistedPeerOnDemandGrammar,
      {
        includeReplayDetails: replay,
        recordRecoveryInputs: !ownNotice,
        beforeHydrationScope: async () => {
          if (!hold || (replay && !driver.replayedDroppedNotice())) return
          hold = false
          entered.resolve()
          await released.promise
        },
      },
    )
    const observeFreshSeed = async () => {
      await driver.restoreDemand()
      driver.seed!(1, { id: 1, v: { seed: value } }, { seed: value })
      observe(`hydrated row`, driver.restoredRow())
    }
    let notice: Promise<void> | undefined
    try {
      if (ownNotice) {
        // A gap reply, if one answered the echo, has the keys-only form.
        omitReplayDeltas = true
        // Hold delivery at the receiver, while the real coordinator still
        // acknowledges and persists the source commit. The metadata write
        // names the cached row, which this run holds (D23).
        const deliver = driver.holdNextSourceNotice()
        driver.begin()
        driver.rowSet(1, { oldRun: value })
        await driver.commit()
        const beforeCleanup = driver.observe().rowMetadata[1]
        const durableBeforeCleanup = driver.storedRowMetadata?.()[1]
        await driver.restartSource()
        await driver.flush()
        const afterCleanup = driver.observe().rowMetadata[1]
        // The held echo reaches the restarted run's own receiver: `deliver`
        // throws unless the coordinator captured it and the source replaced
        // its receiver. The restarted run's startup read already covers the
        // echo's position, so it may arrive as a late notice.
        const answeredEcho = deliver() > 0
        await driver.flush()
        const afterNotice = driver.observe().rowMetadata[1]
        const durableAfterNotice = driver.storedRowMetadata?.()[1]
        await driver.restoreDemand()
        observe(`own metadata around restart`, {
          beforeCleanup,
          durableBeforeCleanup,
          afterCleanup,
          afterNotice,
          durableAfterNotice,
          afterDemand: driver.observe().rowMetadata[1],
        })
        if (answeredEcho) observe(`restart timing`, timing)
        return
      }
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
      observe(`restart timing`, timing)
      await observeFreshSeed()
    } finally {
      released.resolve()
      await notice?.catch(() => {})
      await driver.cleanup()
      omitReplayDeltas = false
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
    const actualMetadata = trace.find(
      ({ checkpoint }) => checkpoint === `own metadata around restart`,
    )?.value
    if (!isDeepStrictEqual(actualMetadata, expected.ownMetadata))
      return violation(
        `own metadata around restart`,
        `an old source notice gave metadata to a row the restarted run does not hold, or the metadata left its row`,
        noticeRestartLaw,
        { actual: actualMetadata, expected: expected.ownMetadata },
      )
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `hydrated row`,
    )?.value
    return isDeepStrictEqual(actual, expected.hydratedRow)
      ? pass
      : violation(
          `hydrated row`,
          `the new seed did not supply the cached row and metadata`,
          noticeRestartLaw,
          { actual, expected: expected.hydratedRow },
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
 * A peer names a metadata write for row 2 while the same notice may change
 * row 1 (D11). A notice that changes a public row makes the receiver read
 * storage for that row, and the read must not lose row 2's named metadata.
 * Row metadata exists only with its row (D23), so row 2 is a row this tab
 * holds: a row the peer wrote with its first metadata, a held DbClient seed,
 * or a durable row the source updated over its seed. Read the source at the
 * subscriber callback and again after the receiver settles.
 */
const namedMetadataOnReloadLaw = `a named metadata write survives the receiving row reread`
const peerMetadataEdits = [`set`, `clear`] as const
const peerMetadataDemands = [`active`, `retired`] as const
type NamedMetadataReload = {
  demand: (typeof peerMetadataDemands)[number]
  changesRow: boolean
  heldSeed: boolean
  covered?: `equal` | `different`
  edit: (typeof peerMetadataEdits)[number]
  value: number
}
type NamedMetadataReloadExpected = {
  beforeNotice?: { row: unknown; metadata: unknown }
  received: {
    row: unknown
    metadata: unknown
    subscriber: Array<unknown>
    afterLateSeed?: { row: unknown; metadata: unknown }
  }
}
const keepsSeedMetadataLaw = `a source row-only update keeps its seed metadata`
const namedMetadataReloadState = ({
  demand,
  changesRow,
  edit,
  heldSeed,
  covered,
}: Omit<NamedMetadataReload, `value`>) =>
  `${demand} / ${edit} / ${changesRow ? `with row reread` : `metadata alone`}${heldSeed ? ` / held seed` : ``}${covered ? ` / covered ${covered}` : ``}`
const namedMetadataReloadCases = peerMetadataDemands.flatMap((demand) =>
  peerMetadataEdits.flatMap((edit) =>
    [false, true].flatMap(
      (changesRow): Array<Omit<NamedMetadataReload, `value`>> => [
        { demand, changesRow, edit, heldSeed: false, covered: undefined },
        ...(changesRow
          ? [{ demand, changesRow, edit, heldSeed: true, covered: undefined }]
          : []),
        ...([`equal`, `different`] as const).map((covered) => ({
          demand,
          changesRow,
          edit,
          heldSeed: false,
          covered,
        })),
      ],
    ),
  ),
)
oracleProperty<NamedMetadataReload, NamedMetadataReloadExpected>({
  id: `sync-metadata-session.sqlite-named-metadata-alongside-row-reload`,
  law: {
    statement: `A named metadata write reaches the receiving source even when its value already agrees or the same notice requires a reread of a different row. Subscribers see the named metadata with the changed row. A later seed can supply unwritten row data while preserving named metadata.`,
    authority: `Sync metadata session decisions D9 (cached rows and DbClient seeds are seeds, and a later seed governs unwritten objects), D11 (a peer's write in this run is a source write, and the last source write wins), D18 (metadata no source wrote in this run stays as this tab shows it) and D23 (row metadata exists only with its row: metadata.row.set throws when its row is missing, and a receiving tab applies a peer's row metadata only to rows it holds; decision 16's run-only metadata for a missing row no longer exists), and the Collection subscription contract for one commit.`,
    limits: `Node SQLite, one on-demand receiver with active or retired demand and one named set or clear of metadata for a row the peer wrote and delivered before demand retires, a held seed, or a durable row with prior hydration metadata. Metadata for a row this tab does not hold is outside it.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.invalidateFromCommittedTxUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.applyUnreadPeerMetadata`,
    `src/persisted.ts#PersistedCollectionRuntime.applyNamedPeerMetadata`,
    `src/persisted.ts#PersistedCollectionRuntime.replaceCollectionSnapshot`,
    `src/persisted.ts#PersistedCollectionRuntime.applyStoredRow`,
  ],
  histories: {
    arbitrary: fc
      .record({
        demand: fc.constantFrom(...peerMetadataDemands),
        changesRow: fc.boolean(),
        heldSeed: fc.boolean(),
        covered: fc.option(
          fc.constantFrom(`equal` as const, `different` as const),
          {
            nil: undefined,
          },
        ),
        edit: fc.constantFrom(...peerMetadataEdits),
        value: recoveryValueArbitrary,
      })
      .filter(
        ({ heldSeed, changesRow, covered }) =>
          !heldSeed || (changesRow && !covered),
      ),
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
  model: ({ changesRow, covered, edit, heldSeed, value }) => {
    const metadata = edit === `set` ? { peer: value } : absentMarker
    return {
      // The source updates only the row. Before the peer's metadata write,
      // D9 and D18 still give this tab the metadata supplied by its seed.
      beforeNotice: covered
        ? {
            row: { id: 2, v: { source: value } },
            metadata: covered === `different` ? { older: value } : metadata,
          }
        : undefined,
      received: {
        row: changesRow ? { ...cachedRow, v: { peer: value } } : cachedRow,
        metadata,
        subscriber: changesRow ? [metadata] : [],
        afterLateSeed:
          heldSeed || covered
            ? {
                row: {
                  id: 2,
                  v: covered ? { source: value } : { later: value },
                },
                metadata,
              }
            : undefined,
      },
    }
  },
  driver: async (history, observe) => {
    const { demand, changesRow, covered, edit, heldSeed, value } = history
    const driver = await createSQLiteRecoveryDriver(
      persistedPeerOnDemandGrammar,
      {
        recordRecoveryInputs: false,
      },
    )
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
      if (covered) {
        // A source row write makes the row durable while its prior seed
        // metadata remains local until the peer names this metadata object.
        const firstMetadata =
          covered === `different`
            ? { older: value }
            : edit === `set`
              ? { peer: value }
              : undefined
        driver.seed!(2, { id: 2, v: { first: value } }, firstMetadata)
        const sourceRow = { id: 2, v: { source: value } }
        driver.begin()
        driver.update(2, sourceRow, undefined)
        await driver.commit()
        const before = driver.observe()
        observe(
          `before the named metadata write`,
          structuredClone({
            row: before.base[2],
            metadata: before.rowMetadata[2],
          }),
        )
      } else if (heldSeed) {
        driver.seed!(2, { id: 2, v: { first: value } }, { older: value })
      } else {
        // The peer writes row 2 and its first metadata, which the receiver
        // holds before demand retires. A transaction applies its rows, then
        // its metadata, so the metadata lands on row 2.
        await driver.writeThroughPeerCoordinator({
          mutations: [{ type: `insert`, key: 2, value: secondRow }],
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
      if (heldSeed || covered) {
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
    const before = trace.find(
      ({ checkpoint }) => checkpoint === `before the named metadata write`,
    )?.value
    if (!isDeepStrictEqual(before, expected.beforeNotice))
      return violation(
        `before the named metadata write`,
        `the earlier source row-only update changed its seed metadata`,
        keepsSeedMetadataLaw,
        { actual: before, expected: expected.beforeNotice },
      )
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `received`,
    )?.value
    return isDeepStrictEqual(actual, expected.received)
      ? pass
      : violation(
          `received`,
          `the receiving source lost the named metadata at publication or after settling`,
          namedMetadataOnReloadLaw,
          { actual, expected: expected.received },
        )
  },
  reached: (_history, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `route` ? [value as string] : [],
    ),
  calibrations: [
    {
      name: `a later named write hides seed metadata lost by a row-only update`,
      law: keepsSeedMetadataLaw,
      history: { constructed: `active / set / metadata alone / covered equal` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `before the named metadata write`
            ? {
                ...entry,
                value: {
                  ...(entry.value as { row: unknown }),
                  metadata: absentMarker,
                },
              }
            : entry,
        ),
    },
  ],
})

/**
 * D11 orders each source write to a row and its metadata. A deletion clears
 * earlier metadata. Row metadata exists only with its row (D23), so a
 * transaction cannot set metadata on a row it has deleted: the sync API
 * throws. Independent transactions can still order a legal set after its
 * row's delete: the peer sets row 1's metadata in an open transaction while
 * row 1 exists, and an inner transaction deletes the row and commits first
 * (D6). The coordinator then commits the delete and, after it, the set.
 * Under D23 that set applies to a missing row and is dropped, so no
 * publication, live read, storage, restart, or replay shows it. Metadata on a
 * retained row returns after restart. Compare the real local-mutation notice
 * and SQLite replay with the receiving Collection's publication and restored
 * state.
 */
const peerMetadataOrderLaw = `peer delivery preserves the order of row and metadata writes`
const orderedPeerMetadataCuts = [
  `local mutations set then delete`,
  `committed transaction set then delete`,
  `a later transaction sets metadata after its row's delete`,
  `committed transaction clears metadata on a retained row`,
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
    statement: `A peer's row delete clears earlier metadata, and a metadata set that a later transaction applies after its row's delete is dropped: no publication, live read, stored row, restart, or replay shows it. A metadata write on a retained row also survives restart. Live delivery and detailed SQLite replay preserve the same effective metadata writes.`,
    authority: `Sync metadata session decisions D6 (sync transactions are independent and apply in commit order), D11 (among source writes the last one wins) and D23 (row metadata exists only with its row: metadata.row.set throws when its row is missing at the call, metadata.row.get is undefined while the row is missing, and a metadata write that applies after its row's delete is dropped, so a later recreation does not revive it; this retires decision 16's run-only metadata), and the Collection subscription contract for one publication. Implementation choice (2026-12-17): the replay journal's literal entries are internal, so the two-transaction history compares the effect of replaying them in order, not the entries; the journal may still list a set that lands after its row's delete.`,
    limits: `Two native SQLite-backed on-demand Collections, one same-key delete or update batch, or a delete followed by a metadata-only transaction, a live notice, detailed storage replay, and a restart. The two-transaction history submits the coordinator's commits directly, as the peer's independent transactions would reach it. No leader change or browser storage claims beyond this driver.`,
  },
  owns: [
    `src/broadcast-coordinator.ts#BroadcastCollectionCoordinator.applyLocalMutationsOnce`,
    `src/persisted.ts#deleteRowMetadataMutation`,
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
    const clearsMetadata =
      cut === `committed transaction clears metadata on a retained row`
    const keepsRow =
      cut === `local mutations keep the written row` ||
      cut === `local mutations recreate the deleted row` ||
      clearsMetadata
    const local = cut.startsWith(`local mutations`)
    // A set applied after its row's delete is dropped (D23).
    const hasMetadata = keepsRow && !clearsMetadata
    // A retained row keeps the cached fields of a partial update. An
    // earlier delete removes those fields before a later update.
    const row =
      cut === `local mutations keep the written row` || clearsMetadata
        ? { ...cachedRow, v: { after: value } }
        : keepsRow
          ? { id: 1, v: { after: value } }
          : absentMarker
    const writtenMetadata = { written: value }
    const metadata = hasMetadata ? writtenMetadata : absentMarker
    const durableMetadata = keepsRow ? metadata : absentMarker
    const effectiveWrites = clearsMetadata
      ? [{ type: `delete`, key: 1 }]
      : hasMetadata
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
    const driver = await createSQLiteRecoveryDriver(
      persistedPeerOnDemandGrammar,
      {
        recordRecoveryInputs: false,
      },
    )
    const read = () => {
      const { base, rowMetadata } = driver.observe()
      return { row: base[1], metadata: rowMetadata[1] }
    }
    let unsubscribe: (() => void) | undefined
    try {
      // Deliver the initial stream position before the tested write, so each
      // tested write reaches the receiver as a contiguous named notice.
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
      // The inner transaction's delete commits first; the outer transaction's
      // set, made while row 1 existed, commits after it.
      const replayDeleteThenSet = async () => {
        const removal = await driver.writeThroughPeerCoordinator({
          mutations: [remove],
        })
        const set = await driver.writeThroughPeerCoordinator({
          mutations: [],
          rowMetadataMutations: [
            { type: `set`, key: 1, value: update.metadata },
          ],
        })
        // Compare the journal's replay effect, not its entries. Replayed in
        // order, the second entry's set lands after the first entry deleted
        // row 1, so it is dropped (decision 23) even if the journal lists it.
        return removal && set
          ? [
              ...removal,
              ...set.filter(
                (mutation) => mutation.type !== `set` || mutation.key !== 1,
              ),
            ]
          : undefined
      }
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
        : cut === `a later transaction sets metadata after its row's delete`
          ? {
              notice: undefined,
              replay: await replayDeleteThenSet(),
            }
          : {
              notice: undefined,
              replay: await driver.writeThroughPeerCoordinator(
                cut === `committed transaction set then delete`
                  ? { mutations: [update, remove] }
                  : { mutations: [{ ...update, metadata: undefined }] },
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

// The missed notice and the delivered notice give the receiver different
// information. A keys-only pull can repair the missed durable row, but only
// the delivered notice names the trigger's write: an equal row write, or a
// metadata write for a second row this tab holds. At a newer watermark, a
// later durable write to that key must win.
//
// Decision 23 keeps row metadata with its row, so a peer's metadata write
// names a row the peer and this tab hold: `metadata.row.set` throws for a
// missing row, and a receiving tab applies a peer's row metadata only to rows
// it holds. The second-row histories therefore deliver row 2 with the stream
// position, before demand retires, and their metadata is durable with it.
const namedGapRoutes = [
  `keys only`,
  `detailed`,
  `rejected`,
  `certified prefix`,
] as const
const namedGapDemands = [`active`, `retired`] as const
const laterWriteCuts = [`before pull reply`, `after pull reply`] as const
type NamedGapHistory = {
  demand: (typeof namedGapDemands)[number]
  route: (typeof namedGapRoutes)[number]
  trigger:
    | `second-row metadata`
    | `second-row metadata after equal row`
    | `second-row metadata before unrelated write`
    | `second-row metadata before later set`
    | `second-row metadata before later clear`
    | `second-row metadata before metadata-free insert`
    | `equal row`
    | `metadata before a later write`
    | `metadata before a later delete`
  laterWriteCut: (typeof laterWriteCuts)[number] | null
  priorLocalMetadata: boolean
  value: number
}
const namedGapCases = namedGapDemands.flatMap((demand) => {
  const atTrigger = namedGapRoutes.flatMap((route) =>
    ([`second-row metadata`, `equal row`] as const).map((trigger) => ({
      demand,
      route,
      trigger,
      laterWriteCut: null,
      priorLocalMetadata: false,
    })),
  )
  return [
    ...atTrigger,
    {
      demand,
      route: `keys only`,
      trigger: `second-row metadata after equal row`,
      laterWriteCut: null,
      priorLocalMetadata: false,
    },
    {
      demand,
      route: `keys only`,
      trigger: `second-row metadata`,
      laterWriteCut: null,
      priorLocalMetadata: true,
    },
    ...laterWriteCuts.flatMap((laterWriteCut) =>
      (
        [
          `metadata before a later write`,
          `metadata before a later delete`,
          `second-row metadata before unrelated write`,
          `second-row metadata before later set`,
          `second-row metadata before later clear`,
          `second-row metadata before metadata-free insert`,
        ] as const
      ).map((trigger) => ({
        demand,
        route: `keys only` as const,
        trigger,
        laterWriteCut,
        priorLocalMetadata: false,
      })),
    ),
  ] satisfies Array<Omit<NamedGapHistory, `value`>>
})
const namedGapState = ({
  demand,
  route,
  trigger,
  laterWriteCut,
  priorLocalMetadata,
}: Omit<NamedGapHistory, `value`>) =>
  `${demand}/${route}/${trigger}${laterWriteCut ? `/${laterWriteCut}` : ``}${priorLocalMetadata ? `/replaces local metadata` : ``}`
const namedGapLaw = `gap recovery respects delivered writes at the trigger watermark and keeps newer durable writes`
const namedGapMissedRow = (value: number) => ({
  ...cachedRow,
  v: { missed: value },
})
const namedGapNewerRow = (value: number) => ({
  ...cachedRow,
  v: { newer: value },
})
const laterMetadataFreeRow = (value: number) => ({
  id: 2,
  v: { newer: value },
})
const rereadPeerRow = (value: number) => ({
  ...cachedRow,
  v: { followup: value },
})
const observesEarlierPublication = ({ route, trigger }: NamedGapHistory) =>
  (route === `detailed` || route === `rejected`) &&
  trigger === `second-row metadata`
const namesSecondRowMetadata = ({ trigger }: NamedGapHistory) =>
  trigger.startsWith(`second-row metadata`)

oracleProperty<NamedGapHistory, unknown>({
  id: `sync-metadata-session.sqlite-named-gap-trigger`,
  law: {
    statement: `Gap recovery preserves the delivered notice's named row and metadata authority, even when the coordinator certifies only an earlier prefix. Named metadata for a second row this tab holds stays with that row through recovery, live and durable alike, and a named peer write replaces this tab's earlier local metadata for it. A later write to an unrelated key, or a later insert of its row that does not change metadata, leaves that named metadata in place. A later metadata write or clear of the same key wins. After recovery, the next contiguous metadata-only notice can publish while the pull service is held. A later hydration chunk cannot replace a named row even if its write left the row equal.`,
    authority: `Sync metadata session decisions D4 (a hydration seed is older than every source write, so it never supersedes one), D5 (a source insert names the whole row and replaces a row that only a seed supplied), D6 (accepted transactions apply in commit order), D9 (cached rows are seeds), D11 (a peer's write in this run is a source write, and the last source write wins), D15 (when this tab cannot tell what a source wrote, only a stored row that differs from the one it holds counts as written) and D23 (row metadata exists only with its row: metadata.row.set throws when its row is missing, metadata.row.get is undefined while the row is missing, and a receiving tab applies a peer's row metadata only to rows it holds; decision 16's run-only metadata for a missing row no longer exists); the persisted transaction format (a mutation envelope replaces or deletes the row's metadata only when it sets metadataChanged); the project glossary's exact-ID reconciliation boundary.`,
    limits: `The native SQLite coordinator drops one real notice before a live trigger. Both active and retired demand cover the cached row and, in the second-row histories, row 2, which the stream-position commit delivers before demand retires. The keys-only and certified-prefix routes receive SQLite's reply without its optional replay deltas; the detailed control keeps real stored deltas; the rejected control fails the pull. Both observe the earlier row's separate publication. The controlled prefix reply was captured from SQLite before the trigger. The ahead cuts add a durable write or delete around the reply. A metadata-free insert before the reply is followed by an unrelated row reread. The equal missed row has a contiguous follow-up notice while any additional pull is held. Equal named-row histories compare a later hydration chunk. Metadata for a row this tab does not hold is outside these histories.`,
  },
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.processCommittedTxUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.recoverFromSeqGapUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.noteNamedPeerWrites`,
    `src/persisted.ts#PersistedCollectionRuntime.reloadUnknownWritesUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
  ],
  histories: {
    arbitrary: fc.oneof(
      ...namedGapCases.map(
        ({ demand, route, trigger, laterWriteCut, priorLocalMetadata }) =>
          fc.record({
            demand: fc.constant(demand),
            route: fc.constant(route),
            trigger: fc.constant(trigger),
            laterWriteCut: fc.constant(laterWriteCut),
            priorLocalMetadata: fc.constant(priorLocalMetadata),
            value: recoveryValueArbitrary,
          }),
      ),
    ),
    fixedSeeds: [2_220_067],
    runs: 8,
    states: namedGapCases.map(namedGapState),
    constructed: namedGapCases.map((scenario) => {
      const state = namedGapState(scenario)
      return {
        name: state,
        enters: [state],
        build: ({ value }) => ({ ...scenario, value }),
      }
    }),
  },
  model: (history) => {
    const { trigger, priorLocalMetadata, value } = history
    // The named writes in the history determine expected source authority. A
    // later durable write to a covered row replaces both its value and the
    // earlier named metadata (D11). Row metadata lives with its row (D23), so
    // the metadata this tab reads for a held row is the metadata stored with
    // it: a later set supplies its value, and a later clear or a delete of
    // the row leaves none. The later insert envelope of row 2 carries no
    // `metadataChanged`, so it replaces the row's value and leaves the row's
    // metadata as the trigger named it.
    const equal = trigger === `equal row`
    const equalMissedRow = trigger === `second-row metadata after equal row`
    const unrelated = trigger === `second-row metadata before unrelated write`
    const newer = trigger === `metadata before a later write`
    const removed = trigger === `metadata before a later delete`
    const laterSet = trigger === `second-row metadata before later set`
    const laterClear = trigger === `second-row metadata before later clear`
    const laterInsert =
      trigger === `second-row metadata before metadata-free insert`
    const checksFollowingReread =
      laterInsert && history.laterWriteCut === `before pull reply`
    const row =
      equal || equalMissedRow
        ? cachedRow
        : newer || unrelated
          ? namedGapNewerRow(value)
          : removed
            ? absentMarker
            : namedGapMissedRow(value)
    const metadata = equal
      ? undefined
      : newer || laterSet
        ? { newer: value }
        : removed || laterClear
          ? absentMarker
          : { trigger: value }
    return {
      rowBeforeNotice: cachedRow,
      // Row 2 is held in both demands. Local metadata written on it before
      // the gap is this tab's own source write.
      secondRowBeforeNotice: namesSecondRowMetadata(history)
        ? {
            row: secondRow,
            metadata: priorLocalMetadata ? { local: value } : absentMarker,
          }
        : undefined,
      // Detailed replay applies the missed transaction before the trigger
      // (D6, commit order). The rejected pull falls back to one storage read,
      // which already holds both durable writes.
      earlierPublication: observesEarlierPublication(history)
        ? {
            row: namedGapMissedRow(value),
            metadata:
              history.route === `rejected` ? { trigger: value } : absentMarker,
          }
        : undefined,
      settlement: {
        row,
        // The metadata-free insert replaces held row 2 in either demand.
        addedRow: laterInsert ? laterMetadataFreeRow(value) : undefined,
        durableAddedRow: laterInsert ? laterMetadataFreeRow(value) : undefined,
        metadata,
        durableMetadata: metadata,
      },
      afterSeed: equal ? row : undefined,
      afterContiguousNotice: equalMissedRow ? { next: value } : undefined,
      afterKnownReread: checksFollowingReread
        ? {
            row: rereadPeerRow(value),
            liveMetadata: { trigger: value },
            durableMetadata: { trigger: value },
          }
        : undefined,
    }
  },
  driver: async (history, observe) => {
    const { demand, route, trigger, laterWriteCut, priorLocalMetadata, value } =
      history
    const removed = trigger === `metadata before a later delete`
    const equal = trigger === `equal row`
    const equalMissedRow = trigger === `second-row metadata after equal row`
    const laterSet = trigger === `second-row metadata before later set`
    const laterClear = trigger === `second-row metadata before later clear`
    const laterInsert =
      trigger === `second-row metadata before metadata-free insert`
    const checksFollowingReread =
      laterInsert && laterWriteCut === `before pull reply`
    const metadataKey = namesSecondRowMetadata(history) ? 2 : 1
    const nextPullEntered = createEventGate()
    const allowNextPull = createEventGate()
    let following = false
    let observing = false
    let pulls = 0
    let rejected = false
    let laterVersion: number | undefined
    const replies: Array<{
      route: `keys only` | `detailed` | `full reload` | `failure`
      watermark?: number
      touchedKeys?: ReadonlyArray<string | number>
    }> = []
    const commitLaterWrite = async () => {
      laterVersion = await driver.submitPeerCommit(
        laterInsert
          ? {
              mutations: [
                { type: `insert`, key: 2, value: laterMetadataFreeRow(value) },
              ],
            }
          : laterSet || laterClear
            ? {
                mutations: [],
                rowMetadataMutations: [
                  laterClear
                    ? { type: `delete`, key: 2 }
                    : { type: `set`, key: 2, value: { newer: value } },
                ],
              }
            : removed
              ? {
                  mutations: [
                    { type: `delete`, key: 1, value: namedGapMissedRow(value) },
                  ],
                }
              : {
                  mutations: [
                    { type: `insert`, key: 1, value: namedGapNewerRow(value) },
                  ],
                  rowMetadataMutations: [
                    { type: `set`, key: 1, value: { newer: value } },
                  ],
                },
        true,
      )
    }
    const driver = await createSQLiteRecoveryDriver(
      persistedPeerOnDemandGrammar,
      {
        recordRecoveryInputs: false,
        includeReplayDetails: route === `detailed`,
        beforePullSince: async () => {
          if (following) {
            nextPullEntered.resolve()
            await allowNextPull.promise
          }
          if (!observing) return
          pulls++
          if (route === `rejected`) {
            rejected = true
            throw new Error(`the history rejected gap recovery`)
          }
          if (laterWriteCut === `before pull reply` && pulls === 1)
            await commitLaterWrite()
        },
        observePullSince: (response) => {
          if (!observing) return
          replies.push(
            !response.ok
              ? { route: `failure` }
              : response.requiresFullReload
                ? { route: `full reload`, watermark: response.latestRowVersion }
                : {
                    route: response.deltas ? `detailed` : `keys only`,
                    watermark: response.latestRowVersion,
                    touchedKeys: [
                      ...response.changedKeys,
                      ...response.deletedKeys,
                    ],
                  },
          )
        },
      },
    )
    let unsubscribe: (() => void) | undefined
    // The keys-only and certified-prefix routes answer with keys only; the
    // detailed route keeps SQLite's replay deltas.
    omitReplayDeltas = route === `keys only` || route === `certified prefix`
    try {
      // A second-row history delivers row 2 with the stream position, so the
      // peer's later metadata write names a row both Collections hold (D23).
      const streamVersion = await driver.submitPeerCommit({
        mutations: [
          { type: `insert`, key: 3, value: { id: 3, v: `stream position` } },
          ...(namesSecondRowMetadata(history)
            ? [{ type: `insert` as const, key: 2, value: secondRow }]
            : []),
        ],
      })
      await driver.flush()
      if (demand === `retired`) driver.retireDemand()
      if (priorLocalMetadata) {
        try {
          for (const local of [value + 1, value]) {
            driver.begin()
            driver.rowSet(2, { local })
            await driver.commit()
          }
        } catch (error) {
          const id: unknown = driver.sourceCommitIds().at(-1)
          if (
            typeof id === `string` &&
            !driver.observe().receipts.includes(`rejected`)
          )
            throw error
        }
        const ids: ReadonlyArray<unknown> = driver.sourceCommitIds()
        const valid = ids.filter(
          (id) => typeof id === `string` && id.length > 0,
        )
        const outcome = {
          applied: driver
            .observe()
            .receipts.filter((receipt) => receipt === `applied`).length,
          identities: new Set(valid).size,
        }
        observe(`source transaction identities`, outcome)
        if (outcome.applied !== 2 || outcome.identities !== 2) return
      }
      const missedKey = equal ? 3 : 1
      const missedVersion = await driver.submitPeerCommit(
        {
          mutations: [
            {
              type: `update`,
              key: missedKey,
              value: equal
                ? { id: 3, v: { missed: value } }
                : equalMissedRow
                  ? cachedRow
                  : namedGapMissedRow(value),
            },
          ],
        },
        true,
      )
      await driver.flush()
      if (route === `certified prefix`)
        await driver.replyNextPullWithCurrentPrefix(streamVersion)
      const beforeNotice = driver.observe()
      let earlierPublication: { row: unknown; metadata: unknown } | undefined
      if (observesEarlierPublication(history))
        unsubscribe = driver.subscribeRows(() => {
          if (earlierPublication) return
          const source = driver.observe()
          earlierPublication = {
            row: source.base[1],
            metadata: source.rowMetadata[metadataKey],
          }
        })
      const afterReply =
        laterWriteCut === `after pull reply`
          ? driver.holdRecovery(`response`)
          : undefined
      observing = true
      let triggerVersion: number
      if (priorLocalMetadata) {
        // Use the peer's source commit so both Collections supply their own
        // identities. It is the only write between the missed commit and reply.
        await driver.peer!(
          metadataKey,
          `metadata`,
          undefined,
          { trigger: value },
          false,
          false,
        )
        triggerVersion = missedVersion + 1
      } else {
        triggerVersion = await driver.submitPeerCommit(
          equal
            ? { mutations: [{ type: `insert`, key: 1, value: cachedRow }] }
            : {
                mutations: [],
                rowMetadataMutations: [
                  { type: `set`, key: metadataKey, value: { trigger: value } },
                ],
              },
        )
      }
      const flushed = driver.flush()
      if (afterReply) {
        try {
          await Promise.race([
            afterReply.reached,
            flushed.then(() => {
              throw new Error(`the keys-only reply never reached its hold`)
            }),
          ])
          await commitLaterWrite()
        } finally {
          afterReply.release()
        }
      }
      await flushed
      observing = false
      const source = driver.observe()
      const settlement = {
        row: source.base[1],
        addedRow: laterInsert ? source.base[2] : undefined,
        durableAddedRow: laterInsert ? driver.storedRows?.()[2] : undefined,
        metadata: equal ? undefined : source.rowMetadata[metadataKey],
        durableMetadata: equal
          ? undefined
          : driver.storedRowMetadata?.()[metadataKey],
      }
      let afterKnownReread
      let rereadContiguous = false
      if (checksFollowingReread && laterVersion !== undefined) {
        // The first reply already certifies the insert, so this new notice
        // directly triggers a read for the unrelated public key.
        const rereadVersion = await driver.submitPeerCommit({
          mutations: [{ type: `update`, key: 1, value: rereadPeerRow(value) }],
        })
        const earlier = driver.peerNoticePosition(laterVersion)
        const current = driver.peerNoticePosition(rereadVersion)
        rereadContiguous =
          rereadVersion === laterVersion + 1 &&
          earlier !== undefined &&
          current?.term === earlier.term &&
          current.seq === earlier.seq + 1
        await driver.flush()
        const reread = driver.observe()
        afterKnownReread = {
          row: reread.base[1],
          liveMetadata: reread.rowMetadata[2],
          durableMetadata: driver.storedRowMetadata?.()[2],
        }
      }
      if (equal) {
        driver.seed!(1, { id: 1, v: { seed: value } }, undefined)
        await driver.flush()
      }
      let afterContiguousNotice: unknown
      let nextVersion: number | undefined
      let contiguous = false
      if (equalMissedRow) {
        following = true
        nextVersion = await driver.submitPeerCommit({
          mutations: [],
          rowMetadataMutations: [
            { type: `set`, key: 2, value: { next: value } },
          ],
        })
        const triggerPosition = driver.peerNoticePosition(triggerVersion)
        const nextPosition = driver.peerNoticePosition(nextVersion)
        contiguous =
          triggerPosition !== undefined &&
          nextPosition?.term === triggerPosition.term &&
          nextPosition.seq === triggerPosition.seq + 1
        const settled = driver.flush()
        try {
          // Compare the source while a pull would still be blocked. The
          // contiguous notice is enough to publish its own metadata.
          await Promise.race([nextPullEntered.promise, settled])
          afterContiguousNotice = driver.observe().rowMetadata[2]
        } finally {
          allowNextPull.resolve()
          await settled
        }
      }
      observe(`source cuts`, {
        rowBeforeNotice: beforeNotice.base[1],
        secondRowBeforeNotice: namesSecondRowMetadata(history)
          ? { row: beforeNotice.base[2], metadata: beforeNotice.rowMetadata[2] }
          : undefined,
        earlierPublication,
        settlement,
        afterSeed: equal ? driver.observe().base[1] : undefined,
        afterContiguousNotice,
        afterKnownReread,
      })
      observe(`gap reply`, {
        streamVersion,
        missedVersion,
        triggerVersion,
        nextVersion,
        contiguous,
        rereadContiguous,
        laterVersion,
        missedKey,
        pulls,
        rejected,
        replies,
        replayed: driver.replayedDroppedNotice(),
      })
    } finally {
      allowNextPull.resolve()
      unsubscribe?.()
      await driver.cleanup()
      omitReplayDeltas = false
    }
  },
  check: (history, trace, expected) => {
    if (history.priorLocalMetadata) {
      const identities = differs(
        `source transaction identities`,
        `distinct applied source commits have distinct reconciliation IDs`,
        trace.find(
          (entry) => entry.checkpoint === `source transaction identities`,
        )?.value,
        { applied: 2, identities: 2 },
      )
      if (identities) return identities
    }
    const gap = trace.find((entry) => entry.checkpoint === `gap reply`)
      ?.value as NamedGapObservation | undefined
    if (!reachedNamedGap(history, gap))
      return violation(
        `gap reply`,
        `the delivered notice did not enter the scheduled gap route and watermark`,
        namedGapLaw,
        { actual: gap, expected: namedGapState(history) },
      )
    const actual = trace.find(
      (entry) => entry.checkpoint === `source cuts`,
    )?.value
    return isDeepStrictEqual(actual, expected)
      ? pass
      : violation(
          `source cuts`,
          `the receiver lost named authority or replaced a newer write`,
          namedGapLaw,
          { actual, expected },
        )
  },
  reached: (history, trace) =>
    reachedNamedGap(
      history,
      trace.find((entry) => entry.checkpoint === `gap reply`)?.value as
        NamedGapObservation | undefined,
    )
      ? [namedGapState(history)]
      : [],
})

type NamedGapObservation = {
  streamVersion: number
  missedVersion: number
  triggerVersion: number
  nextVersion?: number
  contiguous: boolean
  rereadContiguous: boolean
  laterVersion?: number
  missedKey: number
  pulls: number
  rejected: boolean
  replies: ReadonlyArray<{
    route: string
    watermark?: number
    touchedKeys?: ReadonlyArray<string | number>
  }>
  replayed: boolean
}

function reachedNamedGap(
  { route, trigger, laterWriteCut }: NamedGapHistory,
  gap?: NamedGapObservation,
) {
  if (
    !gap ||
    gap.streamVersion >= gap.missedVersion ||
    gap.missedVersion >= gap.triggerVersion ||
    (trigger === `second-row metadata after equal row` &&
      (!gap.contiguous || gap.nextVersion !== gap.triggerVersion + 1)) ||
    (trigger === `second-row metadata before metadata-free insert` &&
      laterWriteCut === `before pull reply` &&
      !gap.rereadContiguous) ||
    gap.pulls !== 1 ||
    gap.replayed !== (route === `detailed`)
  )
    return false
  if (route === `rejected`) return gap.rejected && gap.replies.length === 0
  const [reply] = gap.replies
  const watermark =
    route === `certified prefix`
      ? gap.missedVersion
      : laterWriteCut === `before pull reply`
        ? gap.laterVersion
        : gap.triggerVersion
  return (
    gap.replies.length === 1 &&
    reply?.route === (route === `certified prefix` ? `keys only` : route) &&
    reply.watermark === watermark &&
    !gap.rejected &&
    (laterWriteCut === null ||
      (gap.laterVersion !== undefined &&
        gap.laterVersion > gap.triggerVersion)) &&
    reply.touchedKeys?.includes(gap.missedKey) === true
  )
}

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
    const driver = await createSQLiteRecoveryDriver(
      persistedPeerOnDemandGrammar,
      {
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
      },
    )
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
