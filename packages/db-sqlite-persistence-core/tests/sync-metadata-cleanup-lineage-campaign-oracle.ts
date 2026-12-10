/**
 * Construct each held boundary/role/update-mode/metadata profile with random
 * values and fresh successors. Every generated output passes the same actual
 * lifecycle qualification as the named construction. Corruptions reach the
 * same comparison; no concrete expected result is registered separately.
 */
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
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

export function registerMetadataCleanupLineage({
  property,
  owns,
  receive,
}: {
  property: string
  owns: ReadonlyArray<string>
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
  oracleProperty({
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
    calibrations: constructed.flatMap((construction) => [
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
          result.cuts.find((cut) => cut.name === `cleanup settled`)!.callbacks[
            callbackIndex
          ]!.cleaned = false
          result.callbacks[callbackIndex]!.cleaned = true
        }),
      },
    ]),
    timeout: 120_000,
  })
}
