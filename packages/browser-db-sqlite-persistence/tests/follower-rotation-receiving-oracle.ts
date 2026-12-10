/**
 * The persisted follower model owns admission and applied settlement. Native
 * receivers share its scheduling and comparison. A delivery held after native
 * RPC receipt is still pending; after all retained successes the model admits
 * partial restoration and requires each owed revision at an applied receipt.
 * Both hosts also retire a demand while its remote result remains pending.
 */
import {
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../../db/tests/oracle-assertion-adapter'
import { violation } from '../../db/tests/oracle-property'
import { followerRotationReceivingHistory } from '../../db-sqlite-persistence-core/tests/follower-rotation-oracle'
import { runFollowerReceiver } from './follower-rotation-receiver'
import type {
  OraclePropertyOptions,
  Verdict,
} from '../../db/tests/oracle-property'
import type { RotatedReacquisitionHistory } from '../../db-sqlite-persistence-core/tests/follower-rotation-oracle'
import type { InvokeFollowerTab } from './follower-rotation-receiver'

type OpenTab = (version: number, held: boolean) => Promise<InvokeFollowerTab>
type Observe = (state: string, value: unknown) => void

const retainedCallerStates = [
  `rotated follower received both owner notices`,
  `native response held before wrapper delivery`,
  `raw subscription observed a public rotation truncate`,
  `applied revisions covered retained demand`,
  `release leaves transport pending`,
] as const
const reachLaw = `native follower receiving reach`

export function followerRotationReceiverOptions(
  host: `node` | `opfs`,
  withTabs: (run: (open: OpenTab) => Promise<void>) => Promise<void>,
): Omit<
  OraclePropertyOptions<
    RotatedReacquisitionHistory,
    Verdict,
    { history: RotatedReacquisitionHistory }
  >,
  `id` | `owns`
> {
  const states = [
    `rotated follower received both owner notices`,
    `native response held before wrapper delivery`,
    `raw subscription observed a public rotation truncate`,
    `applied revisions covered retained demand`,
    `release leaves transport pending`,
    `abort leaves transport pending`,
    `late retired resolve`,
    `late retired reject`,
    `late retired resolve after retained rejection`,
    `late retired reject after retained rejection`,
    `public subscription acquires and retires across rotation`,
    `compiled query preloads after its rotated demand applies`,
    `retained rejection reached the native wrapper`,
    `later native notice after failed demand retires`,
    `later owner commit repeats an earlier row value`,
    `crossing load settles after a deferred applied receipt`,
    `crossing demand uses its fresh request before source restart`,
    `fresh-only native response while application is held`,
    `fresh-only receipt remains pending before application`,
    `fresh-only native consumer settlement observed`,
    `fresh-only compiled query settled at its applied row`,
    `fresh-only subscription settled at its applied row`,
    `unrotated native applied receipt crosses the core hold`,
    `old native error delivered during fresh index setup`,
    `old native error delivered before the fresh claim binds`,
    `current owner rejection settles the original caller`,
    `crossing owner success after failed demand retain`,
    `crossing owner success after failed demand release`,
    `crossing owner success after failed demand abort`,
    `a notice gap spans an update, deletion and reinsertion`,
    `a notice gap spans a deletion that remains at the source head`,
    `later source writes overtake a held SQLite journal reply`,
    `current native source restart failure remains terminal`,
    `obsolete native restart rejects while current acquisition is held`,
    `obsolete native restart rejects after current rows apply`,
  ] as const
  const construction = `fresh election and both retirement mechanisms after native result receipt`
  const runInput = async (
    history: Parameters<typeof runFollowerReceiver>[1],
    observe: Observe,
  ) => {
    // Every lane gets its own database and actual transport. Preserve failed
    // comparisons from every lane, even when an earlier premise cannot finish.
    const histories =
      history.receivingSchedule === `retained-a-retired-b`
        ? [
            {
              ...history,
              order: [`a`, `b`] as [`a`, `b`],
              fails: `released` as const,
              retirement: `release` as const,
              retiredSettlement: `held` as const,
              newDemand: false,
              noticeBetween: false,
            },
          ]
        : ([
            history,
            {
              ...history,
              order: [`a`, `b`] as [`a`, `b`],
              fails: `b`,
              newDemand: false,
            },
            ...([`retain`, `release`, `abort`] as const).map(
              (failedDemand) => ({
                ...history,
                order: [`a`, `b`] as [`a`, `b`],
                fails: `b` as const,
                noticeBetween:
                  failedDemand === `release`
                    ? history.noticeBetween
                    : failedDemand === `abort` && !history.noticeBetween,
                newDemand: false,
                failedDemand,
              }),
            ),
            {
              ...history,
              order: [`a`, `b`] as [`a`, `b`],
              fails: `b`,
              noticeBetween: false,
              newDemand: false,
              failedDemand: `release`,
              retainedFailure: true,
            },
            {
              ...history,
              fails: `released`,
              retirement: `release`,
              retiredSettlement: `resolve`,
            },
            {
              ...history,
              fails: `released`,
              retirement: `abort`,
              retiredSettlement: `reject`,
            },
            ...([`resolve`, `reject`] as const).map((retiredSettlement) => ({
              ...history,
              fails: `released` as const,
              retirement: `release` as const,
              retainedFailure: true,
              retiredSettlement,
              newDemand: false,
            })),
            {
              ...history,
              fails: `released`,
              retirement: `release`,
              retiredSettlement: `resolve`,
              publicDemand: true,
              newDemand: true,
              compiledDemand: true,
            },
            { ...history, newDemand: true, holdApplication: true },
            { ...history, newDemand: true, demandBeforeSourceRestart: true },
            {
              ...history,
              crossingOnly: true,
              newDemand: true,
              publicDemand: true,
              holdApplication: true,
              demandBeforeSourceRestart: true,
            },
            {
              ...history,
              crossingOnly: true,
              newDemand: true,
              publicDemand: true,
              demandBeforeSourceRestart: true,
            },
            {
              ...history,
              crossingOnly: true,
              newDemand: true,
              compiledDemand: true,
              demandBeforeSourceRestart: true,
            },
            { ...history, unrotatedReceiptControl: true },
            ...(
              [
                `fresh indexing`,
                `rotation before binding`,
                `current owner`,
              ] as const
            ).map((originalRejection) => ({
              ...history,
              fails: `none` as const,
              newDemand: false,
              noticeBetween: false,
              originalRejection,
            })),
            ...([`retain`, `release`, `abort`] as const).map(
              (crossingFailedDemand) => ({
                ...history,
                fails: `b` as const,
                noticeBetween: false,
                newDemand: true,
                demandBeforeSourceRestart: true,
                crossingFailedDemand,
              }),
            ),
            ...(
              [
                `current`,
                `before-current-result`,
                `after-current-result`,
              ] as const
            ).map((restartFailure) => ({
              ...history,
              fails: `none` as const,
              newDemand: false,
              noticeBetween: false,
              restartFailure,
            })),
            ...([`reinsert`, `delete`, `overtaken`] as const).map(
              (journalGap) => ({
                ...history,
                journalGap,
              }),
            ),
          ] as const)
    const failures: Array<unknown> = []
    for (const input of histories) {
      const reached = new Set<string>()
      try {
        await withTabs((open) =>
          runFollowerReceiver(open, input, (state, value) => {
            reached.add(state)
            observe(state, value)
          }),
        )
      } catch (error) {
        // These are authored fixture values. Keep per-lane reach and the
        // original failure even when another lane also fails.
        console.info(
          `Follower native receiving failure`,
          host,
          input,
          [...reached],
          error,
        )
        failures.push(error)
      }
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1)
      throw new AggregateError(
        failures,
        `Independent follower receiving histories`,
        {
          cause: failures[0],
        },
      )
  }
  return {
    law: {
      statement: `A fresh follower holds elected-owner notices until retained demands reacquire, applies the resulting revisions before crossing loads settle, and does not wait for retired transport. Follower notice recovery publishes source revisions in order.`,
      authority: `#2139 design items 2, 6 and 7; #2128 and the glossary's applied-settlement and abort laws; October 30 raw Collection publication decision.`,
      limits: `Three real coordinators, or four for overlapping restart failure, in one ${host} host, one SQLite database, a controlled upstream source, and immediate or optimistic-held outer Collection receipts. Callback attribution is checked for immediate receipts. No live Electric 409 emitter or arbitrary host scheduling claim.`,
    },
    histories: {
      arbitrary: followerRotationReceivingHistory,
      runs: 4,
      fixedSeeds: [2139],
      states,
      constructed: [
        {
          name: construction,
          enters: states,
          build: (history) => ({ ...history }),
        },
      ],
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `fresh elected-owner evidence`,
        plan,
        observe,
        () => runInput(plan.history, observe),
      ),
    check: (plan, trace, judgment) => {
      if (judgment.kind !== `pass`) return judgment
      const seen = new Set(
        trace
          .filter(({ value }) => value === true)
          .map(({ checkpoint }) => checkpoint),
      )
      const required =
        plan.history.receivingSchedule === `retained-a-retired-b`
          ? retainedCallerStates
          : states
      const missing = required.filter((state) => !seen.has(state))
      return missing.length
        ? violation(`receiving states`, missing.join(`, `), reachLaw)
        : judgment
    },
    calibrations: [
      {
        name: `missing native receiving evidence`,
        law: reachLaw,
        history: { constructed: construction },
        corrupt: (trace) => trace.filter(({ value }) => value !== true),
      },
    ],
    reached: (_plan, trace) =>
      trace
        .filter(({ value }) => value === true)
        .map(({ checkpoint }) => checkpoint),
    // A single Chromium test opens three real OPFS connections for each
    // schedule in every generated history. Each individual open retains its
    // own deadline, so a stalled connection still reports the failed premise.
    // A Chromium campaign opens independent three-tab contexts for every
    // receiving history. Individual setup and apply waits retain their bounds.
    timeout: host === `opfs` ? 600_000 : 180_000,
  }
}

// The SIB002 replay selects one receiving schedule. It is not a generated
// full-matrix history: the strict core arbitrary has no receiving selector.
// Keep it enumerated so all four generated histories in each campaign still
// run the complete matrix. Both registrations use the same model, production
// driver and check; only their history sources and required reach differ.
// Replay the former named fixed history with the host property's `.sib002` ID.
export function followerRotationSibReplayOptions(
  ...args: Parameters<typeof followerRotationReceiverOptions>
): ReturnType<typeof followerRotationReceiverOptions> {
  return {
    ...followerRotationReceiverOptions(...args),
    histories: {
      enumerated: [
        {
          order: [`a`, `b`],
          noticeBetween: false,
          fails: `none`,
          newDemand: false,
          receivingSchedule: `retained-a-retired-b`,
        },
      ],
      states: retainedCallerStates,
    },
    label: () =>
      `retained a after native result delivery, with retired b still pending (SIB002)`,
    calibrations: [
      {
        name: `missing retained-caller delivery evidence`,
        law: reachLaw,
        history: { enumerated: 0 },
        corrupt: (trace) =>
          trace.filter(
            ({ checkpoint }) =>
              checkpoint !== `native response held before wrapper delivery`,
          ),
      },
    ],
  }
}
