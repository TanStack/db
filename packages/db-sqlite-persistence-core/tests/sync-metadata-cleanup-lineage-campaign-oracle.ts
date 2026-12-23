/**
 * This oracle owns the promise that cleanup invalidates a held old recovery,
 * and a restart on unchanged storage restores durable metadata, checked on the
 * restarted Collection's rows and metadata after the old notice and callback
 * arrive. Each host that registers it names the production code it owns in its
 * own `owns` list.
 *
 * ```ts
 * collection.cleanup() during a held old recovery       // → invalidates that recovery
 * a restart of the same Collection on unchanged storage // → uses a fresh claim and restores durable metadata
 * the old run's notice and callback arrive later        // → the restart keeps its own later rows and metadata
 * ```
 *
 * Construct each held boundary/role/update-mode/metadata profile with random
 * values and fresh successors. Every generated output passes the same actual
 * lifecycle qualification as the named construction. Corruptions reach the
 * same comparison; no concrete expected result is registered separately.
 */
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import { withRealHost } from '../../db/tests/real-host-budget'
import {
  checkMetadataCleanupLineage,
  cleanupLineagePremiseFailure,
} from './sync-metadata-cleanup-lineage-check-oracle'
import {
  cleanupLineageArbitrary,
  cleanupLineageName,
  cleanupLineageProfiles,
} from './sync-metadata-cleanup-lineage-oracle'
import type { Observation } from '../../db/tests/oracle-property'
import type { MetadataCleanupLineageHistory } from './sync-metadata-cleanup-lineage-oracle'
import type { MetadataCleanupLineageResult } from './sync-metadata-cleanup-lineage-driver'
import type { RealHostBudget } from '../../db/tests/real-host-budget'

function cutNamed(result: MetadataCleanupLineageResult, name: string) {
  const cut = result.cuts.find((entry) => entry.name === name)
  if (!cut) throw new Error(`cleanup run relabel lacks ${name}`)
  return cut
}

/**
 * Core sync-run tokens are opaque: a run may allocate a new token at restart
 * as well as at cleanup. This relabels only receiving identities of a recorded
 * result. Cuts before cleanup keep the initial run, cuts from cleanup to the
 * restart take `cleanupRun`, and later cuts take `restartedRun`; every
 * callback and exact-claim reference to a run moves with it. Rows, metadata,
 * status and storage stay as production recorded them. With the default
 * labels the result is an equally lawful account; the other labels below are
 * the wrong answers the comparison must reject: cleanup that keeps the old run
 * (`0, 2`) and a restart that returns to it (`1, 0`).
 */
function relabelRuns(
  result: MetadataCleanupLineageResult,
  cleanupRun = 1,
  restartedRun = 2,
) {
  const copy = structuredClone(result)
  const initial = copy.cuts[0]!
  const restarted = cutNamed(copy, `new run restored`)
  if (
    initial.target?.kind !== `managed` ||
    restarted.target?.kind !== `managed`
  )
    throw new Error(`cleanup run relabel lacks exact managed targets`)
  const oldClaimId = initial.target.claimId
  const newClaimId = restarted.target.claimId
  const firstNewCallback = restarted.callbackIndex
  const cleanupIndex = copy.cuts.findIndex(
    (entry) => entry.name === `cleanup started`,
  )
  const restartIndex = copy.cuts.indexOf(restarted)
  const callbackRun = (index: number) =>
    index < firstNewCallback ? 0 : restartedRun
  for (const [index, cut] of copy.cuts.entries()) {
    cut.coreRun =
      index < cleanupIndex
        ? 0
        : index < restartIndex
          ? cleanupRun
          : restartedRun
    cut.callbacks = cut.callbacks.map((callback, callbackIndex) => ({
      ...callback,
      coreRun: callbackRun(callbackIndex),
    }))
    cut.claims = cut.claims.map((entry) => ({
      ...entry,
      coreRun:
        entry.adapter === 0 && entry.claim.claimId === oldClaimId
          ? 0
          : entry.adapter === 0 && entry.claim.claimId === newClaimId
            ? restartedRun
            : entry.coreRun,
    }))
  }
  copy.callbacks = copy.callbacks.map((callback, index) => ({
    ...callback,
    coreRun: callbackRun(index),
  }))
  return copy
}

export function registerMetadataCleanupLineage({
  property,
  owns,
  realHost,
  receive,
}: {
  property: string
  owns: ReadonlyArray<string>
  /** A real-host receiver's budget (`realHostBudget()`): its bases and, at pull-request size, a covering subset of its constructions and calibrations. Absent for the Node owners, which run in full. */
  realHost?: RealHostBudget
  receive: (
    history: MetadataCleanupLineageHistory,
  ) => Promise<MetadataCleanupLineageResult>
}) {
  const constructed = cleanupLineageProfiles.map((profile) => {
    const name = cleanupLineageName(profile)
    return {
      name,
      enters: [name],
      build: (history: MetadataCleanupLineageHistory) => ({
        ...history,
        ...profile,
        requiredState: name,
      }),
    }
  })
  const drive =
    (
      mutate?: (result: MetadataCleanupLineageResult) => void,
      transform?: (
        history: MetadataCleanupLineageHistory,
      ) => MetadataCleanupLineageHistory,
    ) =>
    async (
      history: MetadataCleanupLineageHistory,
      observe: (checkpoint: string, value: unknown) => void,
    ) => {
      const actual = transform ? transform(history) : history
      const result = await receive(actual)
      mutate?.(result)
      const verdict = checkMetadataCleanupLineage(actual, result)
      // Restart token allocation is lawful: the same recorded account with
      // fresh opaque run tokens at cleanup and at restart must still pass.
      // A comparison that rejected it would demand one token-allocation
      // scheme, which the sync-run contract leaves open.
      if (!mutate && !transform && verdict.kind === `pass`) {
        const accepted =
          checkMetadataCleanupLineage(actual, relabelRuns(result)).kind ===
          `pass`
        console.info(
          `METADATA_CLEANUP_RUN_RELABEL_CONTROL ${JSON.stringify({ history: actual, accepted })}`,
        )
        if (!accepted)
          throw new Error(
            `a lawful restart run-token allocation was rejected by its comparison control`,
          )
      }
      if (
        transform &&
        verdict.kind === `violation` &&
        verdict.law === `selected cleanup lineage state is reached`
      ) {
        const accepted =
          checkMetadataCleanupLineage(
            { ...actual, requiredState: cleanupLineageName(actual) },
            result,
          ).kind === `pass`
        console.info(
          `METADATA_CLEANUP_PROFILE_CONTROL ${JSON.stringify({ history, actual, accepted })}`,
        )
        if (!accepted)
          throw new Error(
            `correcting only the cleanup required profile did not repair its control`,
          )
      }
      const entered =
        result.completed && !cleanupLineagePremiseFailure(actual, result)
          ? [cleanupLineageName(actual)]
          : []
      console.info(
        `METADATA_CLEANUP_LINEAGE_EVIDENCE ${JSON.stringify({ history, actual, calibration: Boolean(mutate || transform), result, verdict, entered })}`,
      )
      observe(`cleanup lineage`, {
        cuts: result.cuts.map(
          ({ name, source, status, coreRun, callbackIndex }) => ({
            name,
            source,
            status,
            coreRun,
            callbackIndex,
          }),
        ),
        entered,
        verdict:
          verdict.kind === `violation`
            ? { law: verdict.law, checkpoint: verdict.checkpoint }
            : undefined,
      })
    }
  const received = (trace: ReadonlyArray<Observation>) =>
    trace.find((entry) => entry.checkpoint === `cleanup lineage`)?.value as
      | {
          entered: Array<string>
          verdict?: { law?: string; checkpoint: string }
        }
      | undefined
  const relabelConstruction = cleanupLineageName({
    phase: `application`,
    role: 0,
    fullRows: false,
    metadata: `set`,
  })
  withRealHost(
    realHost,
    oracleProperty,
  )({
    id: property,
    owns,
    law: {
      statement: `Cleanup invalidates a held old recovery. A same-Collection restart uses a fresh claim on unchanged storage, restores durable metadata, and retains its own later rows/metadata after original old notice and callback delivery.`,
      authority: `Glossary cleanup/restart/claim definitions; sync metadata D9/D18/D21/23 and SessionModel; primary response/read/application recovery oracle.`,
      limits: `One on-demand recovery and same-storage restart, two keys, controlled peer metadata, partial/full updates and both elected roles. No expiry/rotation or cleanup scheduling deadline. Each host supplies its actual receiving route.`,
    },
    histories: {
      arbitrary: cleanupLineageArbitrary,
      runs: 8,
      fixedSeeds: [20561208],
      constructed,
      states: constructed.map(({ name }) => name),
    },
    model: cleanupLineageName,
    driver: drive(),
    check: (_history, trace, expected) => {
      const result = received(trace)
      if (!result)
        return violation(
          `cleanup lineage`,
          `missing receiving result`,
          `cleanup lineage receiving completes`,
        )
      if (result.verdict)
        return violation(
          result.verdict.checkpoint,
          `${result.verdict.law} failed`,
          result.verdict.law,
        )
      return result.entered.includes(expected)
        ? pass
        : violation(
            `cleanup lineage`,
            `missing selected generated cleanup state`,
            `selected cleanup lineage state is reached`,
          )
    },
    reached: (_history, trace) => received(trace)?.entered ?? [],
    calibrations: [
      ...constructed.flatMap((construction) => [
        {
          name: `real construction keeps its selected profile: ${construction.name}`,
          history: { constructed: construction.name },
          law: `selected cleanup lineage state is reached`,
          difference: `selected cleanup lineage state is reached failed`,
          driver: drive(undefined, (history) => ({
            ...history,
            role: history.role === 0 ? 1 : 0,
          })),
        },
        {
          name: `old original cannot replace current source metadata: ${construction.name}`,
          history: { constructed: construction.name },
          law: `cleanup and restart preserve the current run metadata`,
          driver: drive((result) => {
            result.cuts.find(
              (cut) => cut.name === `old original delivered`,
            )!.source.rowMetadata[1] = { oldOriginalWrong: true }
          }),
        },
        {
          name: `last active cut retains Collection availability: ${construction.name}`,
          history: { constructed: construction.name },
          law: `active current run retains Collection availability`,
          difference: `active current run retains Collection availability failed`,
          driver: drive((result) => {
            result.cuts.find(
              (cut) => cut.name === `missing row recreated`,
            )!.status = `crashed`
          }),
        },
        {
          name: `old callback is retired when cleanup settles: ${construction.name}`,
          history: { constructed: construction.name },
          law: `selected cleanup lineage state is reached`,
          difference: `selected cleanup lineage state is reached failed`,
          driver: drive((result) => {
            const callbackIndex = result.cuts[0]!.callbackIndex
            result.cuts.find(
              (cut) => cut.name === `cleanup settled`,
            )!.callbacks[callbackIndex]!.cleaned = false
            result.callbacks[callbackIndex]!.cleaned = true
          }),
        },
      ]),
      ...[
        {
          name: `cleanup cannot keep the old core run token`,
          relabel: (result: MetadataCleanupLineageResult) =>
            relabelRuns(result, 0, 2),
        },
        {
          name: `restart cannot return to the old core run token`,
          relabel: (result: MetadataCleanupLineageResult) =>
            relabelRuns(result, 1, 0),
        },
        {
          name: `restart callback cannot name the old core run`,
          relabel: (result: MetadataCleanupLineageResult) => {
            const relabeled = relabelRuns(result)
            const restarted = cutNamed(relabeled, `new run restored`)
            restarted.callbacks[restarted.callbackIndex]!.coreRun = 0
            return relabeled
          },
        },
      ].map(({ name, relabel }) => ({
        name,
        history: { constructed: relabelConstruction },
        law: `selected cleanup lineage state is reached`,
        difference: `selected cleanup lineage state is reached failed`,
        driver: drive((result) => {
          Object.assign(result, relabel(result))
        }),
      })),
    ],
    timeout: 120_000,
  })
}
