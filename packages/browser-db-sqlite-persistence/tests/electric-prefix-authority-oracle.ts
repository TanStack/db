/**
 * This oracle owns the promise that a storage omission proof does not turn raw
 * physical loss after reinsertion into a tracked source deletion, checked on
 * each host's real SQLite triggers and a real Electric SDK callback. Each host
 * that registers it names the production code it owns in its own `owns` list.
 *
 * ```ts
 * a stale SDK callback after raw physical loss of a reinserted row // → is not recorded as a source deletion
 * a consistent control                                             // → keeps its complete source result
 * ```
 *
 * The shared storage omission law receives real SQLite triggers and a real SDK
 * callback on each host. Direct proof and source calls remain separate facts:
 * automatic eager Browser admission may detect incompatible keys first.
 * Consistent controls must retain their complete source result. Physical
 * corruption may instead fail loudly; this oracle invents no recovery policy.
 */
import fc from 'fast-check'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import {
  checkPrefixAuthority,
  prefixAuthorityModel,
  prefixLosses,
} from '../../db-sqlite-persistence-core/tests/source-prefix-authority-oracle'
import { withReceivingDiagnostics } from '../../db/tests/receiving-diagnostics'
import { withRealHost } from '../../db/tests/real-host-budget'
import { sourceHeadViolation } from './electric-convergence-oracle'
import { checkPrefixPublicSafety } from './electric-prefix-publication-oracle'
import { prefixSourceRow } from './electric-prefix-row'
import type { PrefixAuthorityHistory } from '../../db-sqlite-persistence-core/tests/source-prefix-authority-oracle'
import type { ElectricPrefixAuthorityResult } from './electric-prefix-authority-sdk-driver'
import type { Observation, Verdict } from '../../db/tests/oracle-property'
import type { RealHostBudget } from '../../db/tests/real-host-budget'

// Completion is a source application/readiness/failure observation. SDK match
// utilities and future provider requests do not establish this checkpoint.
const sourceDeliveryCompleted = (result: ElectricPrefixAuthorityResult) =>
  result.source.sourceCompletion.some(
    (event) =>
      event.event === `source failed` ||
      (event.atHead &&
        (event.event === `mark ready` ||
          (event.event === `applied` && (event.writes ?? 0) > 0))),
  )

// A calibration's wrong answer: the recorded result with one cut changed.
const corruptPrefixResult =
  (
    change: (
      result: ElectricPrefixAuthorityResult,
      history: PrefixAuthorityHistory,
    ) => ElectricPrefixAuthorityResult,
  ) =>
  (trace: ReadonlyArray<Observation>, history: PrefixAuthorityHistory) =>
    trace.map((entry) => ({
      ...entry,
      value: change(entry.value as ElectricPrefixAuthorityResult, history),
    }))

export function registerElectricPrefixAuthority(
  driver: (
    history: PrefixAuthorityHistory,
  ) => Promise<ElectricPrefixAuthorityResult>,
  options: {
    id: string
    host: string
    owns: Array<string>
    realHost?: RealHostBudget
  },
) {
  withRealHost(
    options.realHost,
    oracleProperty,
  )({
    id: options.id,
    owns: options.owns,
    law: {
      statement: `An omission proof does not turn raw physical loss after reinsertion into a tracked source deletion; the real stale callback preserves the source's safety boundary.`,
      authority: `Shared source-prefix-authority-oracle.ts; SyncPersistenceCapabilityV1.hasAppliedSourcePrefix; November25 source-publication decision.`,
      limits: `Installed SDK and controlled HTTP on ${options.host}. Peer journal edges are applied through real SQLite; raw DELETE is an invariant witness. Source proof calls are observed separately from the direct proof. A raw corruption may fail loudly; no automatic-recovery promise is added.`,
    },
    histories: {
      arbitrary: fc.record({
        loss: fc.noShrink(fc.constantFrom(...prefixLosses)),
        key: fc.string({ minLength: 1, maxLength: 8 }),
        value: fc.integer(),
        olderEdges: fc.integer({ min: 0, max: 12 }),
      }),
      runs: 16,
      fixedSeeds: [50076],
      states: [...prefixLosses],
      constructed: prefixLosses.map((loss) => ({
        name: loss,
        enters: [loss],
        build: (history: PrefixAuthorityHistory) => ({ ...history, loss }),
      })),
    },
    model: prefixAuthorityModel,
    driver: async (history, observe) => {
      const result = await driver(history)
      console.info(
        `PREFIX_AUTHORITY_EVIDENCE ${JSON.stringify({ property: options.id, history, result })}`,
      )
      observe(`received stale source callback`, result)
    },
    reached: (history, trace) => {
      const result = trace[0]?.value as
        ElectricPrefixAuthorityResult | undefined
      const expected = prefixAuthorityModel(history)
      return result &&
        (sourceDeliveryCompleted(result) ||
          checkPrefixPublicSafety(history, result.source) !== undefined) &&
        result.source.readsBeforeSuffix > 0 &&
        result.authority.keyEvidence === expected.keyEvidence &&
        result.authority.present === expected.present &&
        result.authority.sourceCompatible &&
        result.authority.reached === history.loss
        ? [history.loss]
        : []
    },
    check: (history, trace, expected) => {
      const result = trace[0]?.value as
        ElectricPrefixAuthorityResult | undefined
      return withReceivingDiagnostics(
        checkElectricPrefixAuthority(history, result, expected),
        result?.cleanupErrors ?? [],
      )
    },
    calibrations: [
      ...prefixLosses.map((loss) => ({
        name: `missing real stale callback at ${loss}`,
        law: `source-prefix receiving reach`,
        history: { constructed: loss },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) => ({
            ...entry,
            value: {
              ...(entry.value as ElectricPrefixAuthorityResult),
              source: {
                ...(entry.value as ElectricPrefixAuthorityResult).source,
                readsBeforeSuffix: 0,
              },
            },
          })),
      })),
      {
        name: `a repaired final result cannot hide stale subscriber publication`,
        law: `source-prefix public safety`,
        history: { constructed: `present-after-reinsert` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) => ({
            ...entry,
            value: {
              ...(entry.value as ElectricPrefixAuthorityResult),
              source: {
                ...(entry.value as ElectricPrefixAuthorityResult).source,
                publications: [{ exposed: [], subscriber: [], changes: [] }],
              },
            },
          })),
      },
      {
        name: `a repaired final result cannot hide pre-failure public loss`,
        law: `source-prefix public safety`,
        history: { constructed: `present-after-reinsert` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) => ({
            ...entry,
            value: {
              ...(entry.value as ElectricPrefixAuthorityResult),
              source: {
                ...(entry.value as ElectricPrefixAuthorityResult).source,
                beforeFailures: [[]],
                cuts: [{ at: `before source failure`, rows: [] }],
              },
            },
          })),
      },
      {
        name: `a terminal source error cannot excuse stale public deletion`,
        law: `source-prefix public safety`,
        history: { constructed: `present-after-reinsert` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) => ({
            ...entry,
            value: {
              ...(entry.value as ElectricPrefixAuthorityResult),
              source: {
                ...(entry.value as ElectricPrefixAuthorityResult).source,
                rows: [],
                error: `terminal source failure`,
                publications: [{ exposed: [], subscriber: [], changes: [] }],
                cuts: [{ at: `before source failure`, rows: [] }],
              },
            },
          })),
      },
      ...[
        { name: `missing source completion`, sourceCompletion: [] },
        {
          name: `only an empty reservation receipt`,
          sourceCompletion: [
            { event: `applied` as const, writes: 0, atHead: true },
          ],
        },
      ].map(({ name, sourceCompletion }) => ({
        name: `utility evidence cannot replace ${name}`,
        law: `source-prefix receiving completion`,
        history: { constructed: `present-after-reinsert` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) => ({
            ...entry,
            value: {
              ...(entry.value as ElectricPrefixAuthorityResult),
              source: {
                ...(entry.value as ElectricPrefixAuthorityResult).source,
                sourceCompletion,
              },
            },
          })),
      })),
      ...([`baseline`, `publication`, `settled`, `durable`] as const).map(
        (cut) => ({
          name: `numeric-to-string corruption cannot cross the ${cut} cut`,
          law:
            cut === `durable`
              ? `source-prefix consistent receiving control`
              : `source-prefix public safety`,
          history: { constructed: `present-after-reinsert` },
          corrupt: (
            trace: ReadonlyArray<Observation>,
            history: PrefixAuthorityHistory,
          ) =>
            trace.map((entry) => {
              const recorded = entry.value as ElectricPrefixAuthorityResult
              const wrong = { id: history.key, value: String(history.value) }
              const wrongRows = [
                wrong,
              ] as unknown as ElectricPrefixAuthorityResult[`source`][`rows`]
              return {
                ...entry,
                value: {
                  ...recorded,
                  source: {
                    ...recorded.source,
                    ...(cut === `baseline` ? { before: wrongRows } : {}),
                    ...(cut === `settled` ? { rows: wrongRows } : {}),
                    ...(cut === `durable` ? { durableRows: wrongRows } : {}),
                    ...(cut === `publication`
                      ? {
                          publications: [
                            {
                              exposed: [prefixSourceRow(wrong)],
                              subscriber: [prefixSourceRow(wrong)],
                              changes: [
                                {
                                  type: `update` as const,
                                  key: history.key,
                                  value: wrongRows[0]!,
                                },
                              ],
                            },
                          ],
                        }
                      : {}),
                  },
                },
              }
            }),
        }),
      ),
      // A subscriber fold that loses the row while the exposed snapshot keeps
      // it is a public loss at the fold cut, not only at the final rows.
      {
        name: `a stale subscriber fold cannot hide behind an intact exposed snapshot`,
        law: `source-prefix public safety`,
        history: { constructed: `present-after-reinsert` },
        corrupt: corruptPrefixResult((result, history) => ({
          ...result,
          source: {
            ...result.source,
            publications: [
              {
                exposed: [
                  prefixSourceRow({ id: history.key, value: history.value }),
                ],
                subscriber: [],
                changes: [],
              },
            ],
          },
        })),
      },
      {
        name: `an empty baseline cannot precede the stale callback`,
        law: `source-prefix public safety`,
        history: { constructed: `present-after-reinsert` },
        corrupt: corruptPrefixResult((result) => ({
          ...result,
          source: { ...result.source, before: [] },
        })),
      },
      // A tracked deletion allows the established row and then the empty
      // result, in that order. Returning to the deleted row is a backward cut.
      {
        name: `a tracked deletion cannot publish its deleted row again`,
        law: `source-prefix public safety`,
        history: { constructed: `tracked-delete` },
        corrupt: corruptPrefixResult((result, history) => ({
          ...result,
          source: {
            ...result.source,
            before: [],
            publications: [],
            cuts: [
              {
                at: `before source failure`,
                rows: [{ id: history.key, value: history.value }],
              },
            ],
            rows: [],
          },
        })),
      },
      // Raw physical loss never earns an omission proof. The public cut is
      // judged first, so a wrong proof cannot hide an observed public loss,
      // and a wrong key-evidence premise is reported as the premise.
      {
        name: `raw physical loss cannot acquire an omission proof`,
        law: `source-prefix omission authority`,
        history: { constructed: `raw-after-reinsert` },
        corrupt: corruptPrefixResult((result) => ({
          ...result,
          authority: { ...result.authority, proof: true },
        })),
      },
      {
        name: `a wrong omission proof cannot hide public loss`,
        law: `source-prefix public safety`,
        history: { constructed: `raw-after-reinsert` },
        corrupt: corruptPrefixResult((result) => ({
          ...result,
          authority: { ...result.authority, proof: true },
          source: { ...result.source, rows: [] },
        })),
      },
      {
        name: `consistent key evidence cannot stand for raw physical loss`,
        law: `source-prefix premise`,
        history: { constructed: `raw-after-reinsert` },
        corrupt: corruptPrefixResult((result) => ({
          ...result,
          authority: { ...result.authority, keyEvidence: `consistent` },
        })),
      },
      // Secondary receiving diagnostics travel beside the product verdict.
      // They never replace the public-safety law that the trace violates.
      {
        name: `a public loss keeps its law beside secondary cleanup diagnostics`,
        law: `source-prefix public safety`,
        history: { constructed: `present-after-reinsert` },
        corrupt: corruptPrefixResult((result) => ({
          ...result,
          cleanupErrors: [
            ...(result.cleanupErrors ?? []),
            `secondary database close`,
          ],
          source: { ...result.source, rows: [] },
        })),
      },
      {
        name: `an unsafe publication is observable before source completion`,
        law: `source-prefix public safety`,
        history: { constructed: `present-after-reinsert` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) => ({
            ...entry,
            value: {
              ...(entry.value as ElectricPrefixAuthorityResult),
              source: {
                ...(entry.value as ElectricPrefixAuthorityResult).source,
                sourceCompletion: [],
                publications: [{ exposed: [], subscriber: [], changes: [] }],
                durableRows: undefined,
              },
            },
          })),
      },
    ],
    // Sixteen generated histories can each include a measured >2s initial
    // OPFS schema/restore setup. This is a campaign allowance, not a source
    // application deadline; each actual receiving checkpoint still uses 2s.
    timeout: 120_000,
  })
}

/** The source head is authored independently. A physical fault changes durable
 * storage, but cannot authorize an earlier public result. Fail-loud refusal
 * may leave SQLite damaged only while every exposed/subscriber cut preserves
 * the established result. A later repair cannot erase a bad publication. */
export function checkElectricPrefixAuthority(
  history: PrefixAuthorityHistory,
  result: ElectricPrefixAuthorityResult | undefined,
  expected = prefixAuthorityModel(history),
): Verdict {
  const difference = checkPrefixAuthority(history, result?.authority, expected)
  if (difference && (!result || difference.law === `source-prefix premise`))
    return violation(
      difference.checkpoint,
      difference.difference,
      difference.law,
    )
  if (!result || result.source.readsBeforeSuffix < 1)
    return violation(
      `stale callback received`,
      `No real source-position read preceded the suffix`,
      `source-prefix receiving reach`,
    )
  // A direct proof defect cannot erase a finite wrong public snapshot. The
  // core property judges proof independently; retain both facts in the raw
  // receiving record and report the observed public violation here first.
  const publicSafety = checkPrefixPublicSafety(history, result.source)
  if (publicSafety)
    return violation(
      publicSafety.checkpoint,
      publicSafety.difference,
      `source-prefix public safety`,
    )
  if (difference)
    return violation(
      difference.checkpoint,
      difference.difference,
      difference.law,
    )
  if (
    history.loss === `raw-after-reinsert` &&
    result.source.omissionCalls.some(
      (call) => call.missingKeys.length > 0 && call.proof,
    )
  )
    return violation(
      `source consumes omission proof`,
      `Incompatible physical keys acquired omission authority`,
      `source-prefix omission authority`,
    )
  const rows = (values: ReadonlyArray<{ id: string; value: number }>) =>
    values.map(prefixSourceRow)
  const established = [
    prefixSourceRow({ id: history.key, value: history.value }),
  ]
  const head = expected.providerPresent ? established : []
  if (!sourceDeliveryCompleted(result))
    return violation(
      `receiving premise`,
      `No source application, readiness or terminal failure completed before the durable read`,
      `source-prefix receiving completion`,
    )
  if (
    result.source.error !== undefined &&
    history.loss === `raw-after-reinsert`
  )
    return pass
  if (result.source.durableRows === undefined)
    return violation(
      `receiving premise`,
      `No settled durable observation accompanies the completed consistent control`,
      `source-prefix receiving completion`,
    )
  const mismatch = sourceHeadViolation(head, {
    durableRows: rows(result.source.durableRows),
    tabs: [
      {
        status: result.source.status,
        rows: rows(result.source.rows),
        error: result.source.error,
      },
    ],
  })
  return mismatch
    ? violation(
        `source after stale callback`,
        mismatch,
        `source-prefix consistent receiving control`,
      )
    : pass
}
