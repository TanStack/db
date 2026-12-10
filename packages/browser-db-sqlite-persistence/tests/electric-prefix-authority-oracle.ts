/**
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
import { sourceHeadViolation } from './electric-convergence-oracle'
import { checkPrefixPublicSafety } from './electric-prefix-publication-oracle'
import { prefixSourceRow } from './electric-prefix-row'
import type { PrefixAuthorityHistory } from '../../db-sqlite-persistence-core/tests/source-prefix-authority-oracle'
import type { ElectricPrefixAuthorityResult } from './electric-prefix-authority-sdk-driver'
import type { Observation, Verdict } from '../../db/tests/oracle-property'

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

export function registerElectricPrefixAuthority(
  driver: (
    history: PrefixAuthorityHistory,
  ) => Promise<ElectricPrefixAuthorityResult>,
  options: { id: string; host: string; owns: Array<string> },
) {
  oracleProperty({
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
