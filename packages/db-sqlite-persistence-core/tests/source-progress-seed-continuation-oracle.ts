/**
 * This oracle owns the promise that a compatible source progress token after a
 * partial successor certifies the complete provider materialization, checked on
 * the public row and the atomic durable tuple after the write applies. Each
 * host that registers it names the production code it owns in its own `owns`
 * list.
 *
 * ```ts
 * a partial source write over a hydration seed, then a compatible token // → certifies the provider's complete row, not the merged seed
 *                                                                       // → the applied source write decides the public and durable rows
 * ```
 *
 * A source progress token identifies one complete provider materialization
 * (glossary, source progress token; November25 source-publication decision).
 * D13 permits a different hydration seed to remain visible at restore. D17
 * permits an ordinary partial source write to merge that seed. Those promises
 * do not authorize certifying the merged seed as the provider's result at Q.
 *
 * The independent model folds a complete provider row P with its authored
 * partial b update. It never reads Collection rows, key-set evidence or the
 * production merge helper. The receiver supplies the public row and atomic
 * durable tuple after the write applies. D17 requires the partial write to
 * store the row this tab shows, including its seed merge. Both observations
 * must match that applied write. If the tuple remains compatible at Q, its whole
 * row must equal the provider fold. An incompatible continuation may retain
 * the seed merge; authoritative replacement may supply the complete row.
 *
 * Limits: eager untagged source, one row, two integer fields, one partial
 * successor, no optimistic transaction. Each receiver must separately prove
 * its own source/host path. The core receiver alone makes no Electric claim.
 */
import fc from 'fast-check'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import { withReceivingDiagnostics } from '../../db/tests/receiving-diagnostics'
import { withRealHost } from '../../db/tests/real-host-budget'
import type { Calibration, Observation } from '../../db/tests/oracle-property'
import type { RealHostBudget } from '../../db/tests/real-host-budget'

const timings = [`before-restore`, `after-startup`] as const
const seeds = [`none`, `equal`, `different`] as const
export const seedContinuationHistory = fc.record({
  // Keep each constructed receiving regime in its minimized counterexample;
  // row values still shrink independently of seed timing and presence.
  timing: fc.noShrink(fc.constantFrom(...timings)),
  seed: fc.noShrink(fc.constantFrom(...seeds)),
  a: fc.integer({ min: -20, max: 20 }),
  b: fc.integer({ min: -20, max: 20 }),
  seedDifference: fc.integer({ min: 1, max: 5 }),
  change: fc.integer({ min: 1, max: 5 }),
})
export type SeedContinuationHistory =
  typeof seedContinuationHistory extends fc.Arbitrary<infer Value>
    ? Value
    : never
export type SeedContinuationRow = { id: number; a: number; b: number }
// The sync API declares its input row shape once, including partial updates.
// Keep omitted a representable at that boundary and in actual observations;
// the independent provider model below always supplies complete rows. The
// comparison must reject a missing a rather than hiding it behind a cast.
export type SeedContinuationObservedRow = Omit<SeedContinuationRow, `a`> &
  Partial<Pick<SeedContinuationRow, `a`>>
// These events establish the receiving checkpoint, not a provider strategy.
// Copy them before the final SQLite read, which could otherwise give a pending
// callback time to finish and conceal an incorrectly early observation.
export type SeedContinuationCompletionEvent =
  | { event: `applied` | `rejected`; writes: number }
  | { event: `mark ready` | `source failed` }
export function seedContinuationModel(history: SeedContinuationHistory) {
  const initial = { id: 1, a: history.a, b: history.b }
  const seed = {
    ...initial,
    a: history.a + (history.seed === `different` ? history.seedDifference : 0),
  }
  const complete = { ...initial, b: history.b + history.change }
  return {
    initial,
    seed,
    visibleBefore: history.seed === `none` ? initial : seed,
    partial: { ...(history.seed === `none` ? initial : seed), b: complete.b },
    complete,
    previous: JSON.stringify([`seed-continuation`, initial.a, initial.b]),
    next: JSON.stringify([`seed-continuation`, complete.a, complete.b]),
  }
}
export type SeedContinuationResult = {
  cleanupErrors?: ReadonlyArray<string>
  sourceCompletion: ReadonlyArray<SeedContinuationCompletionEvent>
  continuation: `partial` | `replacement`
  before: {
    token?: string
    compatible: boolean
    row?: SeedContinuationObservedRow
  }
  after: {
    token?: string
    compatible: boolean | undefined
    rows: Array<SeedContinuationObservedRow>
    publicRow?: SeedContinuationObservedRow
  }
}
export type SeedContinuationDriver = (
  history: SeedContinuationHistory,
) => Promise<SeedContinuationResult>
const state = (history: Pick<SeedContinuationHistory, `timing` | `seed`>) =>
  `${history.seed} seed ${history.timing} reaches a source continuation`
const sameRow = (
  left: SeedContinuationObservedRow | undefined,
  right: SeedContinuationRow,
) => left?.id === right.id && left.a === right.a && left.b === right.b
const sourceContinuationSettled = (result: SeedContinuationResult) =>
  result.sourceCompletion.some((entry) =>
    `writes` in entry ? entry.writes > 0 : true,
  )

export function checkSeedContinuation(
  history: SeedContinuationHistory,
  result: SeedContinuationResult | undefined,
) {
  const expected = seedContinuationModel(history)
  if (result && !sourceContinuationSettled(result))
    return violation(
      `receiving premise`,
      `no source continuation completion was recorded before the durable read`,
      `seed receiving completion`,
    )
  if (
    !result ||
    !sameRow(result.before.row, expected.visibleBefore) ||
    (result.before.compatible && result.before.token !== expected.previous)
  )
    return violation(
      `before partial continuation`,
      JSON.stringify(result),
      `seed and predecessor response reached`,
    )
  const continuation = result.before.compatible ? `partial` : `replacement`
  if (result.continuation !== continuation)
    return violation(
      `source continuation selection`,
      JSON.stringify(result),
      `incompatible predecessor receives authoritative replacement`,
    )
  if (
    typeof result.after.compatible !== `boolean` ||
    result.after.token !== expected.next ||
    result.after.rows.length !== 1 ||
    result.after.rows[0]?.b !== expected.complete.b
  )
    return violation(
      `durable successor`,
      JSON.stringify(result.after),
      `accepted source continuation applies its change and token`,
    )
  if (
    result.after.compatible &&
    !sameRow(result.after.rows[0], expected.complete)
  )
    return violation(
      `certified durable successor`,
      JSON.stringify(result.after),
      `source token certifies complete provider materialization`,
    )
  if (
    continuation === `replacement` &&
    (!result.after.compatible ||
      !sameRow(result.after.rows[0], expected.complete))
  )
    return violation(
      `authoritative replacement`,
      JSON.stringify(result.after),
      `complete source replacement establishes certified materialization`,
    )
  const applied =
    continuation === `partial` ? expected.partial : expected.complete
  if (
    !sameRow(result.after.rows[0], applied) ||
    !sameRow(result.after.publicRow, applied)
  )
    return violation(
      `applied source continuation`,
      JSON.stringify(result.after),
      `applied source write agrees with public and durable rows`,
    )
  return pass
}

type SeedContinuationCalibration = Calibration<
  SeedContinuationHistory,
  SeedContinuationHistory
>

/**
 * Replace the recorded continued-source result, or report that the wrong
 * answer does not apply when the clean result lacks the stated premise.
 */
const alterResult =
  (
    change: (
      result: SeedContinuationResult,
      history: SeedContinuationHistory,
    ) => SeedContinuationResult | undefined,
  ) =>
  (trace: ReadonlyArray<Observation>, history: SeedContinuationHistory) => {
    const result = trace[0]?.value as SeedContinuationResult | undefined
    const wrong = result && change(result, history)
    return wrong && [{ ...trace[0]!, value: wrong }, ...trace.slice(1)]
  }

const seedRowFields = [`id`, `a`, `b`] as const

/**
 * Checker controls for a receiver whose driver is cheap enough to run each
 * one cleanly. Each wrong answer edits the receiver's own recorded result at
 * one cut, and its clean premise is the result the receiver actually reached:
 * a corruption that finds no number to stringify, or no replacement branch,
 * does not apply and fails the calibration instead of passing vacuously.
 */
export const seedContinuationReceivingCalibrations: ReadonlyArray<SeedContinuationCalibration> =
  [
    // Rows compare with strict equality. A string of the same digits at the
    // restore cut or in the durable successor is a different runtime value.
    ...(
      [
        [`before a`, `seed and predecessor response reached`],
        [
          `after id`,
          `source token certifies complete provider materialization`,
        ],
        [`after a`, `source token certifies complete provider materialization`],
        [
          `after b`,
          `accepted source continuation applies its change and token`,
        ],
      ] as const
    ).map(([cut, law]): SeedContinuationCalibration => ({
      name: `the seed ${cut} cut keeps its runtime value type`,
      law,
      history: {
        constructed: state({ timing: `before-restore`, seed: `none` }),
      },
      corrupt: alterResult((result) => {
        if (cut === `before a`)
          return typeof result.before.row?.a === `number`
            ? {
                ...result,
                before: {
                  ...result.before,
                  row: {
                    ...result.before.row,
                    a: String(result.before.row.a) as unknown as number,
                  },
                },
              }
            : undefined
        const field = cut === `after id` ? `id` : cut === `after a` ? `a` : `b`
        const row = result.after.rows[0]
        return row && typeof row[field] === `number`
          ? {
              ...result,
              after: {
                ...result.after,
                rows: [
                  {
                    ...row,
                    [field]: String(row[field]) as unknown as number,
                  },
                ],
              },
            }
          : undefined
      }),
    })),
    // D17's partial merge is checked at both public and durable locations.
    // Both receivers keep an equal or different seed's tuple incompatible,
    // and the none seed's compatible, so the durable half of the applied-row
    // law is judged here beside an incompatible tuple for every seed. A wrong
    // b fails first: the successor did not apply the authored change.
    ...seeds.flatMap((seed) =>
      seedRowFields.flatMap((field) =>
        ([`durable`, `public`] as const)
          .filter((location) => location === `durable` || seed !== `none`)
          .map((location): SeedContinuationCalibration => ({
            name: `a ${seed} seed's partial merge cannot leave a wrong ${location} ${field}`,
            law:
              location === `durable` && field === `b`
                ? `accepted source continuation applies its change and token`
                : `applied source write agrees with public and durable rows`,
            history: {
              constructed: state({ timing: `before-restore`, seed }),
            },
            corrupt: alterResult((result) => {
              const row =
                location === `durable`
                  ? result.after.rows[0]
                  : result.after.publicRow
              if (result.continuation !== `partial` || !row) return undefined
              const changed = { ...row, [field]: (row[field] ?? 0) + 1 }
              return {
                ...result,
                after: {
                  ...result.after,
                  ...(location === `durable`
                    ? { compatible: false, rows: [changed] }
                    : { publicRow: changed }),
                },
              }
            }),
          })),
      ),
    ),
    // No receiver reaches an incompatible predecessor: hydration never
    // changes the durable tuple that readSourceProgress judges. This control
    // therefore turns a real partial continuation into the replacement branch
    // the law states. An incompatible predecessor receives the complete
    // provider row, and that durable row does not excuse a partial public row.
    {
      name: `an authoritative seed replacement cannot leave the partial public row`,
      law: `applied source write agrees with public and durable rows`,
      history: {
        constructed: state({ timing: `after-startup`, seed: `different` }),
      },
      corrupt: alterResult((result, history) => {
        const expected = seedContinuationModel(history)
        return result.continuation === `partial`
          ? {
              ...result,
              continuation: `replacement`,
              before: { ...result.before, compatible: false },
              after: {
                ...result.after,
                compatible: true,
                rows: [expected.complete],
                publicRow: expected.partial,
              },
            }
          : undefined
      }),
    },
    // Receiving cleanup that fails after the observation was recorded is a
    // secondary diagnostic. It cannot replace the product violation the
    // completed observation already shows.
    {
      name: `a secondary cleanup failure keeps a certified retained seed primary`,
      law: `source token certifies complete provider materialization`,
      history: {
        constructed: state({ timing: `before-restore`, seed: `different` }),
      },
      corrupt: alterResult((result, history) => ({
        ...result,
        cleanupErrors: [`secondary directory removal`],
        after: {
          ...result.after,
          compatible: true,
          rows: [
            {
              ...seedContinuationModel(history).seed,
              b: seedContinuationModel(history).complete.b,
            },
          ],
        },
      })),
    },
  ]

export function registerSeedContinuationProperty({
  id,
  owns,
  realHost,
  driver,
  calibrations = [],
}: {
  id: string
  owns: ReadonlyArray<string>
  /** A real-host receiver's budget (`realHostBudget()`): its bases and, at pull-request size, a covering subset of its constructions and calibrations. Absent for the Node owners, which run in full. */
  realHost?: RealHostBudget
  driver: SeedContinuationDriver
  /** Receiver-specific checker controls, run beside the shared ones. */
  calibrations?: ReadonlyArray<SeedContinuationCalibration>
}) {
  withRealHost(
    realHost,
    oracleProperty,
  )({
    id,
    owns,
    law: {
      statement: `A compatible source token after a partial successor certifies the complete provider materialization. The applied source write determines public and durable rows, while a provisional hydration seed may remain at the preceding restore cut.`,
      authority: `Glossary source progress token; docs/contributing/oracle-reviews/issue-2209-investigation.md November25 source-publication decision; D13/D17 in 2026-10-22-sync-metadata-session.md.`,
      limits: `One eager row, two integer fields and one partial successor; receiving paths are established separately by their drivers.`,
    },
    histories: {
      arbitrary: seedContinuationHistory,
      runs: 8,
      fixedSeeds: [2220043],
      states: timings.flatMap((timing) =>
        seeds.map((seed) => state({ timing, seed })),
      ),
      constructed: timings.flatMap((timing) =>
        seeds.map((seed) => ({
          name: state({ timing, seed }),
          enters: [state({ timing, seed })],
          build: (history: SeedContinuationHistory) => ({
            ...history,
            timing,
            seed,
          }),
        })),
      ),
    },
    model: seedContinuationModel,
    driver: async (history, observe) => {
      const result = await driver(history)
      console.info(
        `SEED_CONTINUATION_EVIDENCE ${JSON.stringify({ property: id, history, result })}`,
      )
      observe(`continued source`, result)
    },
    reached: (history, trace) => {
      const result = trace[0]?.value as SeedContinuationResult | undefined
      const expected = seedContinuationModel(history)
      return result &&
        sourceContinuationSettled(result) &&
        sameRow(result.before.row, expected.visibleBefore) &&
        (!result.before.compatible ||
          result.before.token === expected.previous) &&
        result.after.token === expected.next
        ? [state(history)]
        : []
    },
    check: (history, trace) => {
      const result = trace[0]?.value as SeedContinuationResult | undefined
      return withReceivingDiagnostics(
        checkSeedContinuation(history, result),
        result?.cleanupErrors ?? [],
      )
    },
    calibrations: [
      ...([`missing`, `id`, `a`, `b`] as const).map((field) => ({
        name: `an applied continuation cannot leave a wrong public ${field}`,
        law: `applied source write agrees with public and durable rows`,
        history: {
          constructed: state({ timing: `before-restore`, seed: `none` }),
        },
        corrupt: (
          trace: ReadonlyArray<Observation>,
          history: SeedContinuationHistory,
        ) =>
          trace.map((entry) => ({
            ...entry,
            value: {
              ...(entry.value as SeedContinuationResult),
              after: {
                ...(entry.value as SeedContinuationResult).after,
                publicRow:
                  field === `missing`
                    ? undefined
                    : {
                        ...seedContinuationModel(history).complete,
                        [field]:
                          seedContinuationModel(history).complete[field] + 1,
                      },
              },
            },
          })),
      })),
      ...[
        { name: `missing completion`, sourceCompletion: [] },
        {
          name: `only an empty reservation receipt`,
          sourceCompletion: [{ event: `applied` as const, writes: 0 }],
        },
      ].map(({ name, sourceCompletion }) => ({
        name: `a seed continuation cannot finish with ${name}`,
        law: `seed receiving completion`,
        history: {
          constructed: state({ timing: `before-restore`, seed: `none` }),
        },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) => ({
            ...entry,
            value: {
              ...(entry.value as SeedContinuationResult),
              sourceCompletion,
            },
          })),
      })),
      {
        name: `a retained seed cannot become a compatible provider result`,
        law: `source token certifies complete provider materialization`,
        history: {
          constructed: state({ timing: `before-restore`, seed: `different` }),
        },
        corrupt: (trace, history) =>
          trace.map((entry) => ({
            ...entry,
            value: {
              ...(entry.value as SeedContinuationResult),
              after: {
                ...(entry.value as SeedContinuationResult).after,
                compatible: true,
                rows: [
                  {
                    ...seedContinuationModel(history).seed,
                    b: seedContinuationModel(history).complete.b,
                  },
                ],
              },
            },
          })),
      },
      {
        name: `missing source progress cannot evade certification`,
        law: `accepted source continuation applies its change and token`,
        history: {
          constructed: state({ timing: `before-restore`, seed: `different` }),
        },
        corrupt: (trace) =>
          trace.map((entry) => ({
            ...entry,
            value: {
              ...(entry.value as SeedContinuationResult),
              after: {
                ...(entry.value as SeedContinuationResult).after,
                token: undefined,
                compatible: undefined,
              },
            },
          })),
      },
      ...calibrations,
    ],
    // Preserve eight histories even when each real host performs cold setup.
    // Source completion still has its separate 2s receiving checkpoint.
    timeout: 120_000,
  })
}
