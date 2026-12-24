/**
 * This oracle owns the promise that a metadata write that applies after its
 * row's delete is dropped, and a metadata-free recreation does not revive it,
 * checked at each committed action in every receiving sync run and in durable
 * storage. Each host that registers it names the production code it owns in its
 * own `owns` list.
 *
 * ```ts
 * begin(); write({ type: 'delete', key }); metadata.row.set(key, m); commit() // → the set is dropped (decision 23)
 * a later metadata-free update that recreates the row                         // → revives no metadata, in any sync run or in storage
 * a later metadata write, delete, truncate or reset                           // → decides the row's metadata
 * ```
 *
 * The primary session model judges metadata-free recreation at its committed
 * action cut, before any later clear can conceal a revived value. The dropped
 * write supplies no metadata in either run or in storage (decision 23), and
 * D9/D18 keep only what the recreated row holds. Each real host then starts
 * two fresh runs from its existing durable cache.
 *
 * Constructions guarantee every effect/path/role/startup boundary. Cached and
 * source-written keys have the same promised delete/set outcome, but separate
 * constructions expose a receiving path that mishandles the cached row.
 * A separate construction requires no later update or at least one later
 * update, so a subsequent metadata-free write cannot conceal recreation reach.
 * Numeric fields shrink while categorical boundaries stay fixed. The separate always-absent
 * I03/I04 properties retain their existing histories, states and run budgets.
 */
import fc from 'fast-check'
import { withReceivingDiagnostics } from '../../db/tests/receiving-diagnostics'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import {
  absentMarker,
  describeMismatch,
} from '../../db/tests/sync-metadata-session-oracle'
import { withRealHost } from '../../db/tests/real-host-budget'
import {
  recreationArbitrary,
  recreationExpected,
  recreationPaths,
  recreationPlan,
  recreationState,
} from './sync-metadata-recreation-history-oracle'
import type {
  MetadataRecreationHistory,
  RecreationVariant,
} from './sync-metadata-recreation-history-oracle'
import type {
  MetadataRecreationResult,
  RecreationFault,
} from './sync-metadata-recreation-record'
import type { Observation, Verdict } from '../../db/tests/oracle-property'
import type { RealHostBudget } from '../../db/tests/real-host-budget'

export type MetadataRecreationObservation = Omit<
  MetadataRecreationResult,
  `sourceCommits` | `receivingProvenance`
>

/** The same primary check is used by campaigns and serialization controls. */
export function checkMetadataRecreation(
  history: MetadataRecreationHistory,
  result: MetadataRecreationObservation | undefined,
  expected = recreationExpected(history),
  realPeer = true,
  coldRestore = true,
): Verdict {
  if (!result)
    return violation(
      `recreation run`,
      `missing receiving observation`,
      `recreation receiving state`,
    )
  const compare = (): Verdict => {
    const { actions, recreationStep } = recreationPlan(history)
    if (result.mismatch)
      return violation(
        `recreation run`,
        describeMismatch(actions, result.mismatch),
        result.mismatch.law,
      )
    if (result.steps !== actions.length)
      return violation(
        `recreation run`,
        `an authored action did not run`,
        `constructive recreation history`,
      )
    const cut = result.cuts.find(({ step }) => step === recreationStep)
    if (
      !cut?.observation ||
      cut.observation.base[history.key] === undefined ||
      cut.observation.base[history.key] === absentMarker ||
      (realPeer &&
        (!cut.peerReplica ||
          cut.peerReplica.rows[history.key] === undefined ||
          cut.peerReplica.rows[history.key] === absentMarker))
    )
      return violation(
        `recreation run`,
        `missing ${recreationState(history)}`,
        `recreation receiving state`,
      )
    if (coldRestore) {
      if (result.cold?.replicas.length !== 2)
        return violation(
          `cold restore`,
          `two fresh sync runs were not observed`,
          `fresh runs restore durable metadata`,
        )
      for (const actual of result.cold.replicas)
        if (JSON.stringify(actual) !== JSON.stringify(expected))
          return violation(
            `cold restore`,
            `fresh source differs from the independent durable projection`,
            `fresh runs restore durable metadata`,
            { actual, expected },
          )
    }
    return pass
  }
  return withReceivingDiagnostics(compare(), [
    ...result.diagnostics.map(
      (diagnostic) =>
        `${diagnostic.checkpoint} at step ${diagnostic.step}: ${JSON.stringify(diagnostic.error)}`,
    ),
    ...result.cleanupErrors,
  ])
}

export function registerMetadataRecreation({
  property,
  owns,
  variants,
  roles = [0, 1],
  realPeer = true,
  coldRestore = true,
  realHost,
  receive,
}: {
  property: string
  owns: ReadonlyArray<string>
  variants: ReadonlyArray<RecreationVariant>
  roles?: ReadonlyArray<0 | 1 | undefined>
  realPeer?: boolean
  coldRestore?: boolean
  /** A real-host receiver's budget (`realHostBudget()`): its bases and, at pull-request size, a covering subset of its constructions and calibrations. Absent for the Node owners, which run in full. */
  realHost?: RealHostBudget
  receive: (
    history: MetadataRecreationHistory,
    fault?: RecreationFault,
  ) => Promise<MetadataRecreationResult>
}) {
  const arbitrary = recreationArbitrary(variants, roles)
  const constructions = variants.flatMap((variant) =>
    recreationPaths.flatMap((path) =>
      roles.flatMap((role) =>
        ([1, 2] as const).flatMap((key) =>
          [false, true].map((laterUpdates) => {
            const selected: MetadataRecreationHistory = {
              family: `recreation`,
              variant,
              path,
              role,
              key,
              repeats: 1,
              updates: laterUpdates ? 1 : 0,
            }
            return {
              name: recreationState(selected),
              enters: [recreationState(selected)],
              build: (history: MetadataRecreationHistory) => ({
                ...history,
                variant,
                path,
                role,
                key,
                updates: laterUpdates ? Math.max(1, history.updates) : 0,
              }),
            }
          }),
        ),
      ),
    ),
  )
  const baseGenerated = {
    name: `base-generated recreation`,
    history: fc.sample(arbitrary, { seed: 2220042, numRuns: 1 })[0]!,
  }
  // A clean eager keep run calibrates faults at recreation, before a later
  // update can trigger the separate receiving defect. This remains grammar input.
  const keepControl = {
    name: `eager recreation sensitivity`,
    history: {
      ...baseGenerated.history,
      variant: `keep` as const,
      path: `partial` as const,
      role: roles[0],
      key: 1 as const,
      updates: 0,
    },
  }
  // The same eager keep run with one later metadata-free update, so a fault
  // can fail after the recreation's first mismatch and a later commit has its
  // own cut. This remains grammar input.
  const laterControl = {
    name: `eager recreation sensitivity with a later update`,
    history: { ...keepControl.history, updates: 1 },
  }
  const laterPlan = recreationPlan(laterControl.history)
  // describeMismatch names the step of the cut that first differed.
  const atStep = (step: number) => `at step ${step} (`
  const recreationCut = atStep(laterPlan.recreationStep)
  const lastCommitCut = atStep(
    laterPlan.actions.reduce(
      (last, action, step) => (action.type === `commit` ? step : last),
      -1,
    ),
  )
  const durableLaw = `keeping metadata does not write it to durable storage, and a write that lands on a missing row is dropped (decisions 9, 18 and 23)`
  /**
   * Recorder calibrations. A wrong durable receiver revives the dropped
   * write from the recreation's commit, and then a later commit throws, a
   * later flush throws, or the cold restore rejects. The check must still
   * report the recreation cut's mismatch, not the later failure or a later
   * cut. A revival that starts only at the last commit must fail at that
   * commit, so the recorder keeps comparing every cut after the first one. A
   * receiver that fails before any action must not pass as a run.
   */
  const recorderCalibrations = [
    ...(
      [
        `durable-revival-then-action`,
        `durable-revival-then-flush`,
        `durable-revival-then-cold`,
      ] as const
    ).map((fault) => ({
      name: `the recreation mismatch survives a later failure (${fault})`,
      history: { fixed: laterControl.name },
      law: durableLaw,
      difference: recreationCut,
      driver: (
        history: MetadataRecreationHistory,
        observe: (checkpoint: string, value: unknown) => void,
      ) => execute(history, observe, fault),
    })),
    {
      name: `a revival that starts at the last commit fails at that cut`,
      history: { fixed: laterControl.name },
      law: durableLaw,
      difference: lastCommitCut,
      driver: (
        history: MetadataRecreationHistory,
        observe: (checkpoint: string, value: unknown) => void,
      ) => execute(history, observe, `late-durable-revival`),
    },
    {
      name: `a receiver that fails at setup is not a completed run`,
      history: { fixed: laterControl.name },
      law: `constructive recreation history`,
      driver: (
        history: MetadataRecreationHistory,
        observe: (checkpoint: string, value: unknown) => void,
      ) => execute(history, observe, `setup-failure`),
    },
  ]
  const read = (trace: ReadonlyArray<Observation>) =>
    trace.find(({ checkpoint }) => checkpoint === `recreation run`)?.value as
      | Omit<MetadataRecreationResult, `sourceCommits` | `receivingProvenance`>
      | undefined
  const execute = async (
    history: MetadataRecreationHistory,
    observe: (checkpoint: string, value: unknown) => void,
    fault?: RecreationFault,
  ) => {
    const { sourceCommits, receivingProvenance, ...semantic } = await receive(
      history,
      fault,
    )
    // The receiving recorder requires the request's actual transaction ID on
    // both coordinators' received notices and drains apply work before this cut.
    // Keep those random identities in raw evidence. The deterministic semantic
    // trace compares public facts, preserving the already-checked correlation.
    console.info(
      `METADATA_RECREATION_EVIDENCE ${JSON.stringify({ history, fault, ...semantic, sourceCommits, receivingProvenance })}`,
    )
    observe(`recreation run`, semantic)
  }
  withRealHost(
    realHost,
    oracleProperty,
  )<MetadataRecreationHistory, ReturnType<typeof recreationExpected>>({
    id: property,
    owns,
    law: {
      statement: `A metadata write that applies after its row's delete is dropped, so a metadata-free update that recreates the row does not revive it in any receiving sync run or in durable storage; only a later governing metadata/delete/truncate/reset effect changes the row's metadata, and fresh runs restore durable metadata.`,
      authority: `D6/D9/D11/D18 and decision 23 in the 2026-10-22 sync metadata decision record; update-keeps in the 2026-10-05 maintainer decision and keeping-is-not-writing in the 2026-10-30 kept-metadata record.`,
      limits: `Two keys, independent nested commits, bounded repeated metadata sets and updates; each registrar states its actual host and supported reset/fresh-run boundary. No response loss or recovery gap is authored here.`,
    },
    histories: {
      arbitrary,
      runs: 8,
      fixedSeeds: [2220042],
      fixed: [baseGenerated, keepControl, laterControl],
      states: constructions.flatMap(({ enters }) => enters),
      constructed: constructions,
    },
    model: recreationExpected,
    driver: (history, observe) => execute(history, observe),
    check: (history, trace, expected) =>
      checkMetadataRecreation(
        history,
        read(trace),
        expected,
        realPeer,
        coldRestore,
      ),
    reached: (history, trace) => {
      const result = read(trace)
      if (!result) return []
      const { actions, recreationStep } = recreationPlan(history)
      const cut = result.cuts.find(({ step }) => step === recreationStep)
      const present = (row: unknown) =>
        row !== undefined && row !== absentMarker
      if (
        result.steps !== actions.length ||
        !cut?.observation ||
        !present(cut.observation.base[history.key]) ||
        (realPeer &&
          (!cut.peerReplica || !present(cut.peerReplica.rows[history.key])))
      )
        return []
      // Reach records the actual receiving premise even when metadata differs.
      // The check above owns that semantic verdict and the durable comparison.
      if (coldRestore && result.cold?.replicas.length !== 2) return []
      return [recreationState(history)]
    },
    calibrations: [
      ...(realPeer
        ? [
            {
              name: `reviving a dropped metadata write in the peer after recreation`,
              history: { fixed: keepControl.name },
              law: `the peer observes committed rows and run-local metadata`,
              driver: (
                history: MetadataRecreationHistory,
                observe: (checkpoint: string, value: unknown) => void,
              ) => execute(history, observe, `peer-revival`),
            },
          ]
        : []),
      {
        name: `reviving a dropped metadata write in durable storage`,
        history: { fixed: keepControl.name },
        law: durableLaw,
        driver: (history, observe) =>
          execute(history, observe, `durable-revival`),
      },
      ...constructions.map((construction) => ({
        name: `a receiver cannot omit ${construction.name}`,
        history: { constructed: construction.name },
        law: `recreation receiving state`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter(({ checkpoint }) => checkpoint !== `recreation run`),
      })),
      ...recorderCalibrations,
      {
        name: `a base-generated receiver cannot omit its selected state`,
        history: { fixed: baseGenerated.name },
        law: `recreation receiving state`,
        corrupt: (trace) =>
          trace.filter(({ checkpoint }) => checkpoint !== `recreation run`),
      },
    ],
    timeout: 120_000,
  })
}
