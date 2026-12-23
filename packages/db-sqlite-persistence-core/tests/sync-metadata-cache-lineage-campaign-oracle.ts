/**
 * This oracle owns the promise that row metadata follows the exact admitting
 * cache claims and the current core sync run, checked on every receiver's rows
 * and metadata after each claim, restart and write. Each host that registers it
 * names the production code it owns in its own `owns` list.
 *
 * ```ts
 * metadata.row.get(key) after a cache claim changes         // → follows the exact admitting claim and the current sync run
 * a retired live claim                                      // → keeps its authority
 * an expired claim                                          // → cannot borrow peer or head authority
 * collection.cleanup(), then a restart on unchanged storage // → restores fresh source and hydration authority
 * ```
 *
 * Each construction splices claim/restart topology into random values and
 * repeated metadata writes. Base and constructed histories share the complete
 * account comparison. Raw authority evidence is judged before a stable public
 * projection enters repeatability; incidental claim/transaction IDs stay raw.
 * Removing an axis loses its receiving role, metadata absence, update mode or
 * lifecycle distinction. The inverse arbitrary rejects a false required tag.
 */
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import { withRealHost } from '../../db/tests/real-host-budget'
import {
  checkMetadataLineage,
  metadataLineagePremiseFailure,
} from './sync-metadata-cache-lineage-check-oracle'
import {
  metadataLineageAccounts,
  metadataLineageArbitrary,
  metadataLineageProfilesForReach,
  metadataLineageState,
} from './sync-metadata-cache-lineage-oracle'
import { metadataLineageBranchControl } from './sync-metadata-cache-lineage-controls'
import type { Observation } from '../../db/tests/oracle-property'
import type { MetadataLineageResult } from './sync-metadata-cache-lineage-driver'
import type { MetadataLineageHistory } from './sync-metadata-cache-lineage-oracle'
import type { RealHostBudget } from '../../db/tests/real-host-budget'

export function registerMetadataCacheLineage({
  property,
  owns,
  realHost,
  receive,
}: {
  property: string
  owns: ReadonlyArray<string>
  /** A real-host receiver's budget (`realHostBudget()`): its bases and, at pull-request size, a covering subset of its constructions and calibrations. Absent for the Node owners, which run in full. */
  realHost?: RealHostBudget
  receive: (history: MetadataLineageHistory) => Promise<MetadataLineageResult>
}) {
  const constructed = metadataLineageProfilesForReach.map((profile) => {
    const name = metadataLineageState(profile)
    return {
      name,
      enters: [name],
      build: (history: MetadataLineageHistory) => ({
        ...history,
        ...profile,
        requiredState: name,
      }),
    }
  })
  const drive =
    (
      mutate?: (
        result: MetadataLineageResult,
        history: MetadataLineageHistory,
      ) => void,
      omitState = false,
      transform?: (history: MetadataLineageHistory) => MetadataLineageHistory,
    ) =>
    async (
      history: MetadataLineageHistory,
      observe: (checkpoint: string, value: unknown) => void,
    ) => {
      const actual = transform ? transform(history) : history
      const result = await receive(actual)
      mutate?.(result, actual)
      const verdict = checkMetadataLineage(actual, result)
      if (
        !mutate &&
        !transform &&
        actual.profile === `expired-receiver-write` &&
        verdict.kind === `pass`
      ) {
        const storeFirst = metadataLineageBranchControl(actual, `terminal`)
        const published = structuredClone(storeFirst)
        published.cuts[2]!.source!.base = structuredClone(
          metadataLineageAccounts(actual)[0]![2]!.source![0]!.base,
        )
        const abandoned = metadataLineageBranchControl(actual, `abandoned`)
        const accepted = [storeFirst, published, abandoned].every(
          (control) => checkMetadataLineage(actual, control).kind === `pass`,
        )
        console.info(
          `METADATA_LINEAGE_BRANCH_CONTROL ${JSON.stringify({ history: actual, accepted })}`,
        )
        if (!accepted)
          throw new Error(
            `a complete lawful lineage account was rejected by its comparison control`,
          )
      }
      if (
        transform &&
        verdict.kind === `violation` &&
        verdict.law === `selected lineage state is reached`
      ) {
        const corrected = {
          ...actual,
          requiredState: metadataLineageState(actual),
        }
        const accepted = checkMetadataLineage(corrected, result).kind === `pass`
        console.info(
          `METADATA_LINEAGE_PROFILE_CONTROL ${JSON.stringify({ history, actual, accepted })}`,
        )
        if (!accepted)
          throw new Error(
            `correcting only the lineage required profile did not repair its control`,
          )
      }
      const entered =
        !omitState &&
        result.completed &&
        !metadataLineagePremiseFailure(actual, result)
          ? [metadataLineageState(actual)]
          : []
      console.info(
        `METADATA_CACHE_LINEAGE_EVIDENCE ${JSON.stringify({ history, actual, calibration: Boolean(mutate || omitState || transform), result, verdict, entered })}`,
      )
      observe(`cache lineage`, {
        cuts: result.cuts.map(({ name, source, status, coreRun, receipt }) => ({
          name,
          source,
          status,
          coreRun,
          ...(receipt
            ? {
                receipt: {
                  state: receipt.state,
                  isDurabilityError: receipt.isDurabilityError,
                  isCancellation: receipt.isCancellation,
                },
              }
            : {}),
        })),
        entered,
        verdict:
          verdict.kind === `violation`
            ? { checkpoint: verdict.checkpoint, law: verdict.law }
            : undefined,
      })
    }
  const received = (trace: ReadonlyArray<Observation>) =>
    trace.find((entry) => entry.checkpoint === `cache lineage`)?.value as
      | {
          entered: Array<string>
          verdict?: { checkpoint: string; law?: string }
        }
      | undefined
  const ordinary = constructed.find((entry) =>
    entry.name.startsWith(`valid-retired:`),
  )!.name
  const expired = constructed.find((entry) =>
    entry.name.startsWith(`expired-receiver-write:`),
  )!.name
  const expiredDemand = constructed.find((entry) =>
    entry.name.startsWith(`expired-receiver-demand:`),
  )!.name
  const renewedDemand = constructed.find(
    (entry) =>
      entry.name.startsWith(`expired-receiver-demand:`) &&
      entry.name.includes(` after renewal`),
  )!.name
  const exactDeadline = constructed.find(
    (entry) =>
      entry.name.startsWith(`expired-receiver-demand:`) &&
      entry.name.endsWith(` at expiry`),
  )!.name
  const renewedExpiredWrite = constructed.find(
    (entry) =>
      entry.name.startsWith(`expired-receiver-write:`) &&
      entry.name.endsWith(` after renewal at expiry`),
  )!.name
  const sameStorage = constructed.find((entry) =>
    entry.name.startsWith(`same-storage-restart:`),
  )!.name
  const forwardedReplacement = constructed.find(
    (entry) =>
      entry.name.startsWith(`valid-retired:`) &&
      entry.name.endsWith(` with forwarded replacement writes`),
  )!.name
  const forwardedPrivate = constructed.find(
    (entry) =>
      entry.name.startsWith(`expired-receiver-demand:`) &&
      entry.name.endsWith(` with forwarded replacement writes`),
  )!.name
  withRealHost(
    realHost,
    oracleProperty,
  )({
    id: property,
    owns,
    law: {
      statement: `Metadata follows exact admitting cache claims and the current core sync run. Retired live claims keep authority, expired claims cannot borrow peer/head authority, and cleanup restores fresh source and hydration authority even on unchanged storage.`,
      authority: `Cache-eviction design claim isolation and expiry rules; sync metadata session D9/D18/D21/D22/23 and SessionModel; glossary cleanup, restart and hydration-seed definitions.`,
      limits: `Two numeric keys, one passive peer claim/coordinator rather than a second public Collection, partial/full on-demand sources, one rotation and bounded repeated metadata writes. Held-response/read/application cleanup is a separate receiving obligation and is not claimed here.`,
    },
    histories: {
      arbitrary: metadataLineageArbitrary,
      runs: 8,
      fixedSeeds: [20561207],
      constructed,
      states: constructed.map(({ name }) => name),
    },
    model: metadataLineageState,
    driver: drive(),
    check: (history, trace, expected) => {
      const result = received(trace)
      if (!result)
        return violation(
          `cache lineage`,
          `missing receiving result`,
          `lineage receiving completes`,
        )
      if (result.verdict)
        return violation(
          result.verdict.checkpoint,
          `${result.verdict.law} failed`,
          result.verdict.law,
        )
      if (
        history.requiredState !== expected ||
        !result.entered.includes(expected)
      )
        return violation(
          `cache lineage`,
          `missing selected generated lineage state`,
          `selected lineage state is reached`,
        )
      return pass
    },
    reached: (_history, trace) => received(trace)?.entered ?? [],
    calibrations: [
      ...constructed.flatMap((construction) => [
        {
          name: `required profile survives generated construction: ${construction.name}`,
          history: { constructed: construction.name },
          law: `selected lineage state is reached`,
          driver: drive(undefined, true),
        },
        {
          name: `real generated construction retains its selected profile: ${construction.name}`,
          history: { constructed: construction.name },
          law: `selected lineage state is reached`,
          difference: `selected lineage state is reached failed`,
          driver: drive(undefined, false, (history) => ({
            ...history,
            role: history.role === 0 ? 1 : 0,
          })),
        },
        {
          name: `current metadata cannot use the head value: ${construction.name}`,
          history: { constructed: construction.name },
          law: `current sync run reads its own metadata`,
          driver: drive((result) => {
            result.cuts[0]!.source!.rowMetadata[1] = { wrongHead: true }
          }),
        },
      ]),
      {
        name: `a wrong per-callback observation survives a correct final cut`,
        history: { constructed: ordinary },
        law: `every obsolete callback preserves current metadata`,
        driver: drive((result) => {
          result.lateAttempts[0]!.source.rowMetadata[1] = {
            lateObsolete: true,
          }
        }),
      },
      ...([`loading`, `error`, `cleaned-up`] as const).map((status) => ({
        name: `obsolete callback cannot report intermediate ${status} status`,
        history: { constructed: ordinary },
        law: `every obsolete callback preserves current metadata`,
        difference: `every obsolete callback preserves current metadata failed`,
        driver: drive((result) => {
          result.lateAttempts[0]!.status = status
        }),
      })),
      {
        name: `expired receiver cannot use the live peer read`,
        history: { constructed: expiredDemand },
        law: `expired exact claim cannot borrow peer authority`,
        driver: drive((result) => {
          const cut = result.cuts.find(
            (entry) => entry.name === `claim expired`,
          )!
          const peer = cut.reads.find((entry) => entry.role === `P0`)!
          const receiver = cut.reads.findIndex(
            (entry) => entry.role === `receiver`,
          )
          cut.reads[receiver] = {
            ...structuredClone(peer),
            role: `receiver`,
            target: cut.reads[receiver]!.target,
          }
        }),
      },
      {
        name: `rejected transaction cannot be durable in another generation`,
        history: { constructed: expired },
        law: `rejected source never transplants into private storage`,
        driver: drive((result) => {
          const cut = result.cuts.find(
            (entry) => entry.name === `source settled after expiry`,
          )!
          cut.catalogue!.committed = [
            ...cut.catalogue!.committed!,
            {
              collection_id: `private-wrong`,
              tx_id: result.requests[0]!.tx.txId,
            },
          ]
        }),
      },
      {
        name: `earlier public mismatch precedes later journal failure`,
        history: { constructed: expired },
        law: `current sync run reads its own metadata`,
        driver: drive((result) => {
          result.cuts[0]!.source!.rowMetadata[1] = { firstWrong: true }
          const cut = result.cuts.find(
            (entry) => entry.name === `source settled after expiry`,
          )!
          cut.catalogue!.committed = [
            ...cut.catalogue!.committed!,
            {
              collection_id: `private-wrong`,
              tx_id: result.requests[0]!.tx.txId,
            },
          ]
        }),
      },
      {
        name: `actual source request is required authority evidence`,
        history: { constructed: ordinary },
        law: `lineage receiving completes`,
        driver: drive((result) => {
          result.requests = []
        }),
      },
      {
        name: `pre-read claim catalogue is required authority evidence`,
        history: { constructed: ordinary },
        law: `lineage receiving completes`,
        difference: `lineage receiving completes failed`,
        driver: drive((result) => {
          const incomplete: Partial<MetadataLineageResult[`cuts`][number]> =
            result.cuts[0]!
          delete incomplete.claimsAtCut
        }),
      },
      {
        name: `live peer diagnostic read is required observation evidence`,
        history: { constructed: ordinary },
        law: `lineage receiving completes`,
        difference: /^lineage receiving completes failed$/,
        driver: drive((result) => {
          result.cuts[0]!.reads = result.cuts[0]!.reads.filter(
            (read) => read.role !== `P0`,
          )
        }),
      },
      {
        name: `expiry requires the recorded exact claim proof`,
        history: { constructed: expiredDemand },
        law: `selected lineage state is reached`,
        difference: `selected lineage state is reached failed`,
        driver: drive((result) => {
          result.expiry = undefined
        }),
      },
      {
        name: `receiver expiry proof cannot name the peer claim`,
        history: { constructed: expiredDemand },
        law: `selected lineage state is reached`,
        difference: `selected lineage state is reached failed`,
        driver: drive((result) => {
          result.expiry!.claimId = result.cuts[0]!.roles.P0!.claimId
        }),
      },
      {
        name: `receiver expiry proof cannot name head storage`,
        history: { constructed: expiredDemand },
        law: `selected lineage state is reached`,
        difference: `selected lineage state is reached failed`,
        driver: drive((result) => {
          const expiredCut = result.cuts.find(
            (cut) => cut.name === `claim expired`,
          )!
          result.expiry!.storageCollectionId =
            expiredCut.roles.W1!.storageCollectionId
        }),
      },
      {
        name: `renewed receiver cannot expire at its initial deadline`,
        history: { constructed: renewedDemand },
        law: `selected lineage state is reached`,
        difference: `selected lineage state is reached failed`,
        driver: drive((result, history) => {
          const expiry = result.expiry!
          const initialDeadline = expiry.renewedFromExpiresAtMs
          if (
            initialDeadline === undefined ||
            initialDeadline >= expiry.expiresAtMs
          )
            throw new Error(
              `renewal calibration has no measured deadline extension`,
            )
          expiry.expiresAtMs = initialDeadline
          expiry.now = initialDeadline + (history.expiryOffset ?? 1)
          result.cuts.find((cut) => cut.name === `claim expired`)!.now =
            expiry.now
        }),
      },
      {
        name: `receiver read rejects at the exact expiry deadline`,
        history: { constructed: exactDeadline },
        law: `expired exact claim cannot borrow peer authority`,
        difference: `expired exact claim cannot borrow peer authority failed`,
        driver: drive((result) => {
          const cut = result.cuts.find(
            (entry) => entry.name === `claim expired`,
          )!
          const peer = cut.reads.find((entry) => entry.role === `P0`)!
          const receiver = cut.reads.findIndex((entry) => entry.role === `R0`)
          cut.reads[receiver] = {
            ...structuredClone(peer),
            role: `R0`,
            target: cut.reads[receiver]!.target,
          }
        }),
      },
      {
        name: `complete refusal catalogue is required authority evidence`,
        history: { constructed: expired },
        law: `lineage receiving completes`,
        driver: drive((result) => {
          result.cuts.find(
            (entry) => entry.name === `source settled after expiry`,
          )!.catalogue!.committed = undefined
        }),
      },
      {
        name: `new work after terminal failure cannot reach persistence`,
        history: { constructed: expired },
        law: `terminal persistence failure refuses new source work`,
        driver: drive((result) => {
          result.terminalAdmission!.after++
        }),
      },
      {
        name: `actual runtime receiver claim is required`,
        history: { constructed: ordinary },
        law: `selected lineage state is reached`,
        driver: drive((result) => {
          result.operations = []
        }),
      },
      {
        name: `fresh same-storage request cannot borrow the peer claim`,
        history: { constructed: sameStorage },
        law: `source work retains its admitting cache claim`,
        driver: drive((result) => {
          const request = result.requests
            .filter((entry) => entry.coreRun > 0)
            .at(-1)!
          request.tx.cacheGenerationClaimId = result.cuts[0]!.roles.P0!.claimId
        }),
      },
      {
        name: `fresh same-storage application cannot substitute the peer claim`,
        history: { constructed: sameStorage },
        law: `source application retains its admitting cache claim`,
        driver: drive((result) => {
          const request = result.requests
            .filter((entry) => entry.coreRun > 0)
            .at(-1)!
          for (const application of result.applications.filter(
            (entry) => entry.tx.txId === request.tx.txId,
          )) {
            application.target = {
              kind: `managed`,
              storageCollectionId:
                result.cuts[0]!.roles.P0!.storageCollectionId,
              claimId: result.cuts[0]!.roles.P0!.claimId,
            }
            application.tx.cacheGenerationClaimId =
              result.cuts[0]!.roles.P0!.claimId
          }
        }),
      },
      {
        name: `forwarded replacement requires the actual provider registration`,
        history: { constructed: forwardedReplacement },
        law: `selected lineage state is reached`,
        difference: `selected lineage state is reached failed`,
        driver: drive((result) => {
          result.providerRegistrations = []
        }),
      },
      {
        name: `replacement request records actual peer leadership`,
        history: { constructed: forwardedReplacement },
        law: `selected lineage state is reached`,
        difference: /^selected lineage state is reached failed$/,
        driver: drive((result) => {
          const route = result.replacementRoutes!.find(
            (entry) => entry.phase === `head`,
          )!
          const request = result.requests.find(
            (entry) =>
              entry.coreRun === route.coreRun &&
              entry.callbackIndex === route.callbackIndex,
          )!
          request.leaderRoles = [true, false]
        }),
      },
      ...[
        {
          name: `forwarded head source write cannot be falsely refused`,
          construction: forwardedReplacement,
          checkpoint: `fresh source supersedes hydration`,
        },
        {
          name: `forwarded private source write cannot be falsely refused`,
          construction: forwardedPrivate,
          checkpoint: `private source prefix`,
        },
      ].map(({ name, construction, checkpoint }) => ({
        name,
        history: { constructed: construction },
        law: `originating receipt preserves claim authority`,
        difference: /^originating receipt preserves claim authority failed$/,
        driver: drive((result) => {
          const index = result.cuts.findIndex((cut) => cut.name === checkpoint)
          const cut = result.cuts[index]!
          cut.receipt = {
            state: `rejected`,
            error: {
              name: `PersistedCollectionDurabilityError`,
              message: `wrong forwarded target calibration`,
            },
            isDurabilityError: true,
          }
          cut.status = `crashed`
          cut.source = undefined
          // The public refusal remains the verdict even when no later cut
          // arrives and completion diagnostics would otherwise fail too.
          result.cuts = result.cuts.slice(0, index + 1)
          result.completed = false
        }),
      })),
      {
        name: `replacement source application uses the actual peer adapter`,
        history: { constructed: forwardedReplacement },
        law: `selected lineage state is reached`,
        difference: /^selected lineage state is reached failed$/,
        driver: drive((result) => {
          const route = result.replacementRoutes!.find(
            (entry) => entry.phase === `head`,
          )!
          const request = result.requests.find(
            (entry) =>
              entry.coreRun === route.coreRun &&
              entry.callbackIndex === route.callbackIndex,
          )!
          for (const application of result.applications.filter(
            (entry) =>
              entry.tx.txId === request.tx.txId &&
              entry.state === `fulfilled` &&
              entry.adapter === 0,
          ))
            application.adapter = 1
        }),
      },
      {
        name: `later hydration refusal retains the active Collection status`,
        history: { constructed: ordinary },
        law: `active current run retains Collection availability`,
        difference: `active current run retains Collection availability failed`,
        driver: drive((result) => {
          result.cuts.find(
            (cut) => cut.name === `source authority rejects later hydration`,
          )!.status = `crashed`
        }),
      },
      {
        name: `old callback is retired when private recovery applies`,
        history: { constructed: expiredDemand },
        law: `selected lineage state is reached`,
        difference: /^selected lineage state is reached failed$/,
        driver: drive((result) => {
          const callbackIndex = result.cuts[0]!.callbackIndex
          result.cuts.find(
            (cut) => cut.name === `receiver recovered privately`,
          )!.callbacks[callbackIndex]!.cleanup = false
          result.callbacks[callbackIndex]!.cleanup = true
        }),
      },
      {
        name: `old callback is retired when same-storage restart applies`,
        history: { constructed: sameStorage },
        law: `selected lineage state is reached`,
        difference: /^selected lineage state is reached failed$/,
        driver: drive((result) => {
          const callbackIndex = result.cuts[0]!.callbackIndex
          result.cuts.find(
            (cut) => cut.name === `Collection restarted`,
          )!.callbacks[callbackIndex]!.cleanup = false
          result.callbacks[callbackIndex]!.cleanup = true
        }),
      },
      {
        // Synthetic account qualification is a checker control, not receiving
        // evidence that production takes the abandonment branch.
        name: `synthetic abandoned callback is already retired at settlement`,
        history: { constructed: expired },
        law: `selected lineage state is reached`,
        difference: `selected lineage state is reached failed`,
        driver: drive((result, history) => {
          const abandoned = metadataLineageBranchControl(history, `abandoned`)
          if (checkMetadataLineage(history, abandoned).kind !== `pass`)
            throw new Error(
              `synthetic abandonment calibration has no qualified baseline`,
            )
          const callbackIndex = abandoned.cuts[0]!.callbackIndex
          abandoned.cuts.find(
            (cut) => cut.name === `source settled after expiry`,
          )!.callbacks[callbackIndex]!.cleanup = false
          abandoned.callbacks[callbackIndex]!.cleanup = true
          Object.assign(result, abandoned)
        }),
      },
      {
        // The same retirement rule at the renewed exact-expiry deadline: the
        // per-cut callback ledger, not the final ledger, decides whether the
        // old callback was retired when the abandoned recovery settled.
        name: `a cleaned final ledger cannot hide an unretired callback at renewed expiry`,
        history: { constructed: renewedExpiredWrite },
        law: `selected lineage state is reached`,
        difference: `selected lineage state is reached failed`,
        driver: drive((result, history) => {
          const abandoned = metadataLineageBranchControl(history, `abandoned`)
          if (checkMetadataLineage(history, abandoned).kind !== `pass`)
            throw new Error(
              `renewed abandonment calibration has no qualified baseline`,
            )
          const callbackIndex = abandoned.cuts[0]!.callbackIndex
          abandoned.cuts.find(
            (cut) => cut.name === `source settled after expiry`,
          )!.callbacks[callbackIndex]!.cleanup = false
          if (
            !abandoned.callbacks[callbackIndex]!.cleanup ||
            !abandoned.cuts.at(-1)!.callbacks[callbackIndex]!.cleanup
          )
            throw new Error(
              `renewed abandonment calibration lacks a cleaned final ledger`,
            )
          Object.assign(result, abandoned)
        }),
      },
      {
        name: `published held work cannot later become an abandoned recovery`,
        history: { constructed: expired },
        law: `expired source fails with local durability error`,
        driver: drive((result, history) => {
          const splice = metadataLineageBranchControl(history, `abandoned`)
          splice.cuts[2]!.source!.base = structuredClone(
            metadataLineageAccounts(history)[0]![2]!.source![0]!.base,
          )
          Object.assign(result, splice)
        }),
      },
    ],
    timeout: 120_000,
  })
}
