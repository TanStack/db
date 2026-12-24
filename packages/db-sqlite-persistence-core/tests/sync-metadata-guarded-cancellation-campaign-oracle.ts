/**
 * This oracle owns the promise that cancelling a source delivery before core
 * handoff erases no completed durable write or actual peer delivery (D21),
 * checked on this tab's source reads (`metadata.row.get`), its rows and the
 * stored metadata after every step. Each host that registers it names the
 * production code it owns in its own `owns` list.
 *
 * ```ts
 * cancel a source delivery before core handoff // → completed durable writes and actual peer deliveries stay
 * a later restore                              // → is its own receiving input, not success of the abandoned receipt
 * successors of the cancelled delivery         // → independent ones survive; dependent ones keep their deciding rejection
 * ```
 *
 * Generated receiving histories for the existing session owner's D21 crossing.
 */
import fc from 'fast-check'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import { withRealHost } from '../../db/tests/real-host-budget'
import { projectMetadataProvenanceIdentities } from './sync-metadata-receiving-premises'
import {
  cancellationExpectations,
  cancellationName,
  cancellationObservedCutsReachState,
  cancellationPremiseFailure,
  checkGuardedCancellation,
} from './sync-metadata-guarded-cancellation-oracle'
import type { Observation } from '../../db/tests/oracle-property'
import type { CancellationHistory } from './sync-metadata-guarded-cancellation-oracle'
import type { CancellationResult } from './sync-metadata-guarded-cancellation-driver'
import type { RealHostBudget } from '../../db/tests/real-host-budget'

type Profile = Omit<CancellationHistory, `value` | `repeats` | `requiredState`>
const ordinaryBase = {
  phase: `after-durable` as const,
  effect: `row` as const,
  seed: `none` as const,
  bareSeed: false,
}
export const cancellationProfiles: ReadonlyArray<Profile> = (
  [`partial`, `full`, `on-demand`] as const
).flatMap((path) =>
  ([0, 1] as const).flatMap((role) => [
    ...(
      [
        `pre-aborted`,
        `before-writer`,
        `after-durable`,
        `after-accepted`,
      ] as const
    ).flatMap((phase) =>
      ([`row`, `metadata`, `replace`] as const).map((effect) => ({
        path,
        role,
        phase,
        effect,
        guarded: true,
        successor: `none` as const,
        seed: `none` as const,
        bareSeed: false,
      })),
    ),
    ...([`independent`, `dependent`, `read-dependent`] as const).map(
      (successor) => ({
        ...ordinaryBase,
        path,
        role,
        guarded: true,
        successor,
      }),
    ),
    ...([`none`, `independent`, `dependent`, `read-dependent`] as const).map(
      (successor) => ({
        ...ordinaryBase,
        path,
        role,
        guarded: false,
        successor,
      }),
    ),
    ...([`before`, `during`] as const).flatMap((seed) =>
      [false, true].map((bareSeed) => ({
        ...ordinaryBase,
        path,
        role,
        seed,
        bareSeed,
        guarded: true,
        successor: `none` as const,
      })),
    ),
    // An abandoned held truncate followed by an accepted truncate in one
    // session: the replacement's truncate is deferred before handoff and
    // abandoned, and the queued truncate still applies (D21, D6).
    {
      ...ordinaryBase,
      path,
      role,
      effect: `replace` as const,
      guarded: true,
      successor: `truncate` as const,
    },
    ...(path === `full`
      ? [true, false].map((guarded) => ({
          ...ordinaryBase,
          path,
          role,
          guarded,
          successor: `same-key-independent` as const,
        }))
      : []),
  ]),
)

/**
 * Payloads and repetition counts remain random in every forced profile. The
 * arbitrary enumerates semantic choices through primitive records, so fresh
 * constructions are legal histories and retain normal shrinking. Each profile
 * has one required construction per campaign; every generated construction is
 * independently subject to the same receiving-premise check below.
 */
export const cancellationHistoryArbitrary: fc.Arbitrary<CancellationHistory> =
  fc
    .record({
      profile: fc.integer({ min: 0, max: cancellationProfiles.length - 1 }),
      value: fc.integer({ min: -100, max: 100 }),
      repeats: fc.integer({ min: 1, max: 3 }),
    })
    .map(
      ({ profile, ...fields }) => ({
        ...cancellationProfiles[profile]!,
        ...fields,
        requiredState: cancellationName({
          ...cancellationProfiles[profile]!,
          ...fields,
        }),
      }),
      (input) => {
        if (input === null || typeof input !== `object`)
          throw new Error(`not a legal cancellation history`)
        const h = input as Partial<CancellationHistory>
        const profile = cancellationProfiles.findIndex((p) =>
          Object.entries(p).every(
            ([key, value]) => h[key as keyof CancellationHistory] === value,
          ),
        )
        if (
          profile < 0 ||
          typeof h.value !== `number` ||
          !Number.isInteger(h.value) ||
          h.value < -100 ||
          h.value > 100 ||
          typeof h.repeats !== `number` ||
          !Number.isInteger(h.repeats) ||
          h.repeats < 1 ||
          h.repeats > 3 ||
          h.requiredState !== cancellationName(h as CancellationHistory)
        )
          throw new Error(`not a legal cancellation profile`)
        return { profile, value: h.value, repeats: h.repeats }
      },
    )

const received = (trace: ReadonlyArray<Observation>) =>
  trace.find((entry) => entry.checkpoint === `guarded cancellation`)?.value as
    CancellationResult | undefined
export function projectGuardedCancellation(
  result: CancellationResult,
): CancellationResult {
  const copy = structuredClone(result)
  // Coverage records and internal bookkeeping are outside this source-key law.
  // Keep the raw result in execution evidence, and retain every judged row,
  // source metadata value, certificate and source-progress fact here.
  for (const cut of copy.cuts) {
    // The checker uses only certificates received before this public cut.
    // Diagnostic read mechanics and heartbeats are retained in raw evidence.
    cut.sourceInputs = {
      reads: [],
      inputs: cut.sourceInputs.inputs.filter(
        (input) =>
          input.kind === `local source commit reply` ||
          input.kind === `received envelope` ||
          (input.kind === `received message` &&
            (input.value as { type?: string }).type === `tx:committed`),
      ),
    }
    if (cut.durable)
      cut.durable.collectionMetadata = cut.durable.collectionMetadata.filter(
        (entry) => entry.key === `cursor`,
      )
  }
  const identities = new Map<string, string>()
  return projectMetadataProvenanceIdentities(copy, (id) => {
    if (!identities.has(id)) identities.set(id, `identity ${identities.size}`)
    return identities.get(id)!
  }) as CancellationResult
}

/** Positive checker control for a legal measurement interval, not host reach.
 * Q/S values come from already judged endpoints. Source and peer stay at Q at
 * the public cut; S publishes and stores during its later diagnostic read.
 * The next public cut retains S and can receive its immutable certificate.
 * S has no certificate at the earlier public cut, whose receipt stays pending.
 */
function progressDuringOrdinaryRead(result: CancellationResult) {
  const copy = structuredClone(result)
  const held = copy.cuts.find((cut) => cut.checkpoint === `durable result held`)
  const queued = copy.cuts.find((cut) => cut.checkpoint === `successor queued`)
  const cancelled = copy.cuts.find(
    (cut) => cut.checkpoint === `cancelled with result held`,
  )
  const final = copy.cuts.find((cut) => cut.checkpoint === `source settled`)
  if (!held || !queued?.durableOrder || !cancelled || !final) return undefined
  queued.durable = structuredClone(final.durable)
  queued.source.base = structuredClone(held.source.base)
  queued.peer = structuredClone(held.peer)
  queued.sourceCommits = structuredClone(held.sourceCommits)
  queued.sourceInputs = structuredClone(held.sourceInputs)
  queued.source.receipts[1] = `pending`
  cancelled.source.base = structuredClone(final.source.base)
  cancelled.source.receipts[1] = `pending`
  cancelled.durable = structuredClone(final.durable)
  cancelled.peer = structuredClone(held.peer)
  cancelled.sourceCommits = structuredClone(final.sourceCommits)
  cancelled.sourceInputs = structuredClone(final.sourceInputs)
  copy.publications = copy.publications.filter(
    (entry) =>
      entry.order < queued.order &&
      JSON.stringify(entry.rows) !== JSON.stringify(final.source.base),
  )
  copy.publications.push({
    order: queued.durableOrder - 0.25,
    rows: structuredClone(final.source.base),
  })
  return copy
}

export function registerGuardedCancellation({
  property,
  owns,
  realHost,
  receive,
}: {
  property: string
  owns: ReadonlyArray<string>
  /** A real-host receiver's budget (`realHostBudget()`): its bases and, at pull-request size, a covering subset of its constructions and calibrations. Absent for the Node owners, which run in full. */
  realHost?: RealHostBudget
  receive: (history: CancellationHistory) => Promise<CancellationResult>
}) {
  const constructed = cancellationProfiles.map((profile) => {
    const name = cancellationName({ ...profile, value: 0, repeats: 1 })
    return {
      name,
      enters: [name],
      build: (history: CancellationHistory) => ({
        ...history,
        ...profile,
        requiredState: name,
      }),
    }
  })
  const corrupt =
    (mutate: (result: CancellationResult) => void) =>
    (trace: ReadonlyArray<Observation>) =>
      trace.map((entry) => {
        if (entry.checkpoint !== `guarded cancellation`) return entry
        const result = structuredClone(entry.value as CancellationResult)
        mutate(result)
        return { ...entry, value: result }
      })
  const clean = constructed.find(
    (c) =>
      c.name ===
      cancellationName({
        ...cancellationProfiles[0]!,
        value: 0,
        repeats: 1,
      }),
  )!
  const accepted = constructed.find(
    (c) =>
      c.name ===
      cancellationName({
        ...cancellationProfiles[0]!,
        phase: `after-accepted`,
        value: 0,
        repeats: 1,
      }),
  )!
  const ordinary = constructed.find(
    (c) =>
      c.name ===
      cancellationName({
        ...cancellationProfiles[0]!,
        guarded: false,
        phase: `after-durable`,
        value: 0,
        repeats: 1,
      }),
  )!
  const dependent = constructed.find(
    (c) =>
      c.name ===
      cancellationName({
        ...cancellationProfiles[0]!,
        phase: `after-durable`,
        successor: `dependent`,
        value: 0,
        repeats: 1,
      }),
  )!
  const ordinarySuccessor = constructed.find(
    (c) =>
      c.name ===
      cancellationName({
        ...cancellationProfiles[0]!,
        guarded: false,
        phase: `after-durable`,
        successor: `independent`,
        value: 0,
        repeats: 1,
      }),
  )!
  const replacedThenTruncated = constructed.find(
    (c) =>
      c.name ===
      cancellationName({
        ...cancellationProfiles[0]!,
        phase: `after-durable`,
        effect: `replace`,
        successor: `truncate`,
        value: 0,
        repeats: 1,
      }),
  )!
  /** A wrong cut list for the deciding prefix; the comparison owns its order. */
  const cutListFaults: ReadonlyArray<{
    name: string
    history: string
    mutate: (cuts: CancellationResult[`cuts`]) => void
  }> = [
    {
      name: `a missing deciding cut`,
      history: dependent.name,
      mutate: (cuts) => void cuts.splice(2, 1),
    },
    {
      name: `a repeated deciding cut`,
      history: dependent.name,
      mutate: (cuts) =>
        void cuts.splice(2, 0, { ...structuredClone(cuts[2]!) }),
    },
    {
      name: `reordered deciding cuts`,
      history: dependent.name,
      mutate: (cuts) => {
        ;[cuts[1], cuts[2]] = [cuts[2]!, cuts[1]!]
      },
    },
    {
      name: `an unknown cut after the deciding prefix`,
      history: dependent.name,
      mutate: (cuts) =>
        void cuts.push({
          ...structuredClone(cuts[cuts.length - 1]!),
          checkpoint: `unknown cut` as never,
        }),
    },
    {
      name: `a restore after a crash`,
      history: dependent.name,
      mutate: (cuts) =>
        void cuts.push({
          ...structuredClone(cuts[cuts.length - 1]!),
          checkpoint: `row-and-token restored`,
        }),
    },
    {
      name: `a missing restore cut`,
      history: clean.name,
      mutate: (cuts) => void cuts.pop(),
    },
  ]
  withRealHost(
    realHost,
    oracleProperty,
  )({
    id: property,
    owns,
    law: {
      statement: `D21 cancellation abandons a source delivery before core handoff without erasing a completed durable write or actual peer delivery. Later restore is its own receiving input, not success of the abandoned receipt. Seeds keep their existing authority; independent successors survive and dependent successors retain their deciding rejection.`,
      authority: `D21, D22, 23 and D9/D11/D15/D17/D18 in the sync metadata session decision record; SyncConfig.commit; the maintainer's 2026-12-07 backend-authority clarification and continuation under D21.`,
      limits: `Two source keys, one guarded delivery, one optional successor, both elected roles and partial/full/on-demand receiving paths. Source inputs are authored; no actual provider, lost writer outcome, lifecycle replacement, or cache rotation is claimed.`,
    },
    histories: {
      arbitrary: cancellationHistoryArbitrary,
      runs: 8,
      fixedSeeds: [2220051],
      constructed,
      states: constructed.map(({ name }) => name),
    },
    model: cancellationExpectations,
    driver: async (history, observe) => {
      const result = await receive(history)
      console.info(
        `METADATA_CANCELLATION_EVIDENCE ${JSON.stringify({ history, result })}`,
      )
      const projected = projectGuardedCancellation(result)
      observe(`guarded cancellation`, projected)
      if (
        !history.guarded &&
        history.successor !== `none` &&
        !checkGuardedCancellation(history, projected)
      ) {
        const control = progressDuringOrdinaryRead(projected)
        const verdict = control
          ? checkGuardedCancellation(history, control)
          : {
              checkpoint: `ordinary diagnostic control`,
              law: `required control`,
              message: `missing control cuts`,
            }
        console.info(
          `METADATA_CANCELLATION_DIAGNOSTIC_CONTROL ${JSON.stringify({ history, verdict: verdict ?? null })}`,
        )
        observe(`ordinary progress during diagnostic read`, verdict ?? null)
      }
    },
    check: (history, trace, expected) => {
      const construction = trace.find(
        (entry) => entry.checkpoint === `generated construction obligation`,
      )?.value as
        { history: CancellationHistory; result: CancellationResult } | undefined
      if (construction) {
        const found = checkGuardedCancellation(
          construction.history,
          construction.result,
        )
        return found
          ? violation(found.checkpoint, found.message, found.law)
          : pass
      }
      const result = received(trace)
      if (!result)
        return violation(
          `guarded cancellation`,
          `missing receiving result`,
          `cancellation receiving execution`,
        )
      const mismatch = checkGuardedCancellation(history, result, expected)
      if (mismatch)
        return violation(mismatch.checkpoint, mismatch.message, mismatch.law)
      const positive = trace.find(
        (entry) =>
          entry.checkpoint === `ordinary progress during diagnostic read`,
      )?.value
      return positive
        ? violation(
            `ordinary progress during diagnostic read`,
            JSON.stringify(positive),
            `ordinary source progress may occur during a later diagnostic read`,
          )
        : pass
    },
    reached: (history, trace) => {
      const result = received(trace)
      return result?.completed &&
        !cancellationPremiseFailure(history, result) &&
        cancellationObservedCutsReachState(
          history,
          result.cuts.map((cut) => cut.checkpoint),
        )
        ? [cancellationName(history)]
        : []
    },
    calibrations: [
      ...constructed.map((construction) => ({
        name: `generated construction preserves its required profile: ${construction.name}`,
        history: { constructed: construction.name },
        law: `cancellation receiving premise`,
        driver: async (
          history: CancellationHistory,
          observe: (checkpoint: string, value: unknown) => void,
        ) => {
          const actual: CancellationHistory = {
            ...history,
            role: history.role === 0 ? 1 : 0,
          }
          const result = await receive(actual)
          console.info(
            `METADATA_CANCELLATION_CONSTRUCTION_CONTROL ${JSON.stringify({ history, actual, result })}`,
          )
          observe(`generated construction obligation`, {
            history: actual,
            result: projectGuardedCancellation(result),
          })
        },
      })),
      ...cutListFaults.map(({ name, history, mutate }) => ({
        name: `the observation cuts reject ${name}`,
        history: { constructed: history },
        law: `cancellation observation cuts`,
        corrupt: corrupt((result) => mutate(result.cuts)),
      })),
      {
        name: `an accepted truncate after an abandoned held truncate applies`,
        history: { constructed: replacedThenTruncated.name },
        law: `consumers see whole applied transactions only (collection.base)`,
        corrupt: corrupt((result) => {
          const final = result.cuts.find(
            (cut) => cut.checkpoint === `source settled`,
          )!
          const baseline = result.cuts[0]!
          final.source.base = structuredClone(baseline.source.base)
        }),
      },
      {
        name: `the accepted control needs actual core acceptance`,
        history: { constructed: accepted.name },
        law: `cancellation receiving premise`,
        corrupt: corrupt((result) => {
          result.proof.accepted = false
        }),
      },
      {
        name: `ordinary source storage and peer observations need one coherent prefix`,
        history: { constructed: ordinarySuccessor.name },
        law: `ordinary observations refine one coherent committed prefix`,
        corrupt: corrupt((result) => {
          const queued = result.cuts.find(
            (cut) => cut.checkpoint === `successor queued`,
          )!
          const final = result.cuts.find(
            (cut) => cut.checkpoint === `source settled`,
          )!
          queued.peer.rows[2] = final.peer.rows[2]
          queued.source.base[2] = `<absent>`
          queued.source.receipts[1] = `pending`
          queued.durable!.rows = queued.durable!.rows.filter(
            (row) => row.key !== 2,
          )
        }),
      },
      {
        name: `ordinary permitted prefixes cannot move backward between public cuts`,
        history: { constructed: ordinarySuccessor.name },
        law: `ordinary observations keep one monotonic committed prefix`,
        corrupt: corrupt((result) => {
          const before = result.cuts.find(
            (cut) => cut.checkpoint === `durable result held`,
          )!
          const queued = result.cuts.find(
            (cut) => cut.checkpoint === `successor queued`,
          )!
          const cancelled = result.cuts.find(
            (cut) => cut.checkpoint === `cancelled with result held`,
          )!
          const final = result.cuts.find(
            (cut) => cut.checkpoint === `source settled`,
          )!
          queued.source.base = structuredClone(final.source.base)
          cancelled.source.base = structuredClone(before.source.base)
          cancelled.source.receipts = [`pending`, `pending`]
          cancelled.durable = structuredClone(before.durable)
          cancelled.peer = structuredClone(before.peer)
        }),
      },
      ...([`peer`, `durable`, `receipt`] as const).map((regression) => ({
        name: `ordinary ${regression} progress cannot regress behind unchanged source rows`,
        history: { constructed: ordinarySuccessor.name },
        law: `ordinary observations keep one monotonic committed prefix`,
        corrupt: corrupt((result) => {
          const before = result.cuts.find(
            (cut) => cut.checkpoint === `durable result held`,
          )!
          const queued = result.cuts.find(
            (cut) => cut.checkpoint === `successor queued`,
          )!
          const cancelled = result.cuts.find(
            (cut) => cut.checkpoint === `cancelled with result held`,
          )!
          const final = result.cuts.find(
            (cut) => cut.checkpoint === `source settled`,
          )!
          for (const cut of [queued, cancelled]) {
            cut.source.base = structuredClone(final.source.base)
            cut.source.receipts = [`pending`, `pending`]
            cut.durable = structuredClone(final.durable)
            cut.peer = structuredClone(final.peer)
          }
          if (regression === `peer`)
            cancelled.peer = structuredClone(before.peer)
          if (regression === `durable`) {
            queued.peer = structuredClone(before.peer)
            cancelled.peer = structuredClone(before.peer)
            cancelled.durable = structuredClone(before.durable)
          }
          if (regression === `receipt`) {
            // Start with a certified successful S prefix, then regress only
            // its receipt. The immutable S certificate itself is unchanged.
            for (const cut of [queued, cancelled]) {
              cut.sourceCommits = structuredClone(final.sourceCommits)
              cut.sourceInputs = structuredClone(final.sourceInputs)
            }
            queued.source.receipts[1] = `applied`
          }
        }),
      })),
      {
        name: `later diagnostic durability cannot justify earlier receipt success`,
        history: { constructed: ordinarySuccessor.name },
        law: `ordinary receipt success has prior certified durability`,
        corrupt: corrupt((result) => {
          const queued = result.cuts.find(
            (cut) => cut.checkpoint === `successor queued`,
          )!
          const final = result.cuts.find(
            (cut) => cut.checkpoint === `source settled`,
          )!
          queued.source.base = structuredClone(final.source.base)
          queued.source.receipts[1] = `applied`
          queued.durable = structuredClone(final.durable)
          queued.sourceCommits = structuredClone(final.sourceCommits)
          queued.sourceInputs = { inputs: [], reads: [] }
        }),
      },
      {
        name: `an applied receipt needs its own storage target certificate`,
        history: { constructed: ordinarySuccessor.name },
        law: `ordinary receipt success has prior certified durability`,
        corrupt: corrupt((result) => {
          const queued = result.cuts.find(
            (cut) => cut.checkpoint === `successor queued`,
          )!
          const final = result.cuts.find(
            (cut) => cut.checkpoint === `source settled`,
          )!
          queued.source.base = structuredClone(final.source.base)
          queued.source.receipts[1] = `applied`
          queued.durable = structuredClone(final.durable)
          queued.sourceCommits = structuredClone(final.sourceCommits)
          queued.sourceInputs = structuredClone(final.sourceInputs)
          const successor = queued.sourceCommits.find(
            (entry) => entry.txId !== result.proof.submitted!.txId,
          )!
          for (const input of queued.sourceInputs.inputs) {
            if (input.kind === `local source commit reply`) {
              const value = input.value as {
                request: { collectionId: string; tx: { txId: string } }
              }
              if (value.request.tx.txId === successor.txId)
                value.request.collectionId = `another storage target`
            }
            if (input.kind === `received envelope`) {
              const value = input.value as {
                collectionId: string
                payload: { txId: string }
              }
              if (value.payload.txId === successor.txId)
                value.collectionId = `another storage target`
            }
          }
        }),
      },
      {
        name: `an applied receipt cannot use an inconsistent certified position`,
        history: { constructed: ordinarySuccessor.name },
        law: `ordinary receipt success has prior certified durability`,
        corrupt: corrupt((result) => {
          const queued = result.cuts.find(
            (cut) => cut.checkpoint === `successor queued`,
          )!
          const final = result.cuts.find(
            (cut) => cut.checkpoint === `source settled`,
          )!
          queued.source.base = structuredClone(final.source.base)
          queued.source.receipts[1] = `applied`
          queued.durable = structuredClone(final.durable)
          queued.sourceCommits = structuredClone(final.sourceCommits)
          queued.sourceInputs = structuredClone(final.sourceInputs)
          const successor = queued.sourceCommits.find(
            (entry) => entry.txId !== result.proof.submitted!.txId,
          )!
          for (const input of queued.sourceInputs.inputs)
            if (input.kind === `local source commit reply`) {
              const value = input.value as {
                request: { tx: { txId: string } }
                response: { latestRowVersion: number }
              }
              if (value.request.tx.txId === successor.txId)
                value.response.latestRowVersion++
            }
        }),
      },
      ...constructed.map((construction, index) => ({
        name: `missing signal ordering: ${construction.name}`,
        history: { constructed: construction.name },
        law: `cancellation receiving premise`,
        corrupt: corrupt((result) => {
          const phase = cancellationProfiles[index]!.phase
          const checkpoint =
            phase === `pre-aborted`
              ? `source settled`
              : phase === `before-writer`
                ? `before coordinator invocation`
                : phase === `after-accepted`
                  ? `core accepted`
                  : `durable result held`
          const cut = result.cuts.find(
            (entry) => entry.checkpoint === checkpoint,
          )!
          cut.signalAborted = !cut.signalAborted
        }),
      })),
      {
        name: `a signal must actually be cancelled`,
        history: { constructed: clean.name },
        law: `cancellation receiving premise`,
        corrupt: corrupt((result) => {
          result.proof.cancelled = false
        }),
      },
      {
        name: `a later failure cannot hide the deciding AbortError`,
        history: { constructed: clean.name },
        law: `abandonment reports AbortError`,
        corrupt: corrupt((result) => {
          result.failure = { name: `Error`, message: `wrong rejection` }
          result.completed = false
          result.diagnostics.push({
            checkpoint: `later restore`,
            error: { name: `Error`, message: `later failure` },
          })
        }),
      },
      {
        name: `a rejected writer result cannot establish durable success`,
        history: { constructed: ordinary.name },
        law: `cancellation receiving premise`,
        corrupt: corrupt((result) => {
          result.proof.reply = {
            request: result.proof.submitted!,
            outcome: `rejected`,
            error: { name: `Error`, message: `writer rejected` },
          }
        }),
      },
      {
        name: `the snapshot must match the certified reply position`,
        history: { constructed: ordinary.name },
        law: `cancellation receiving premise`,
        corrupt: corrupt((result) => {
          result.cuts.find((cut) => cut.checkpoint === `durable result held`)!
            .durable!.latestRowVersion++
        }),
      },
      {
        name: `an abandoned applied receipt is not success`,
        history: { constructed: clean.name },
        law: `a receipt settles when its writes become visible`,
        corrupt: corrupt((result) => {
          result.cuts.find(
            (cut) => cut.checkpoint === `source settled`,
          )!.source.receipts[0] = `applied`
        }),
      },
      {
        name: `a later failure preserves an earlier source mismatch`,
        history: { constructed: clean.name },
        law: `source reads its row metadata (metadata.row.get)`,
        corrupt: corrupt((result) => {
          result.cuts[0]!.source.rowMetadata[1] = { wrong: true }
          result.cuts[0]!.durable = undefined
          result.completed = false
          result.diagnostics.push({
            checkpoint: `later`,
            error: { name: `Error`, message: `later failure` },
          })
        }),
      },
      {
        name: `a fresh run cannot revive cancelled local intent`,
        history: { constructed: clean.name },
        law: `fresh sync runs restore durable objects rather than cancelled local intent`,
        corrupt: corrupt((result) => {
          result.fresh!.replicas[0]!.rows[1] = { wrong: true }
        }),
      },
      {
        name: `transient abandoned row publication cannot hide in the final snapshot`,
        history: { constructed: clean.name },
        law: `source publications follow receiving inputs and commit order`,
        corrupt: corrupt((result) => {
          result.publications.push({
            order: result.cuts[1]!.order - 0.5,
            rows: { 1: { wrong: true }, 2: `<absent>` },
          })
          result.completed = false
          result.fresh = undefined
          result.diagnostics.push({
            checkpoint: `later restore`,
            error: { name: `Error`, message: `later failure` },
          })
        }),
      },
      {
        name: `the eventual row cannot publish before guarded handoff`,
        history: { constructed: accepted.name },
        law: `source publications follow receiving inputs and commit order`,
        corrupt: corrupt((result) => {
          result.publications.push({
            order: result.proof.events.replyReleased! - 0.5,
            rows: result.cuts.find(
              (cut) => cut.checkpoint === `source settled`,
            )!.source.base,
          })
        }),
      },
      {
        name: `guarded row publication still waits for optimistic settlement`,
        history: { constructed: accepted.name },
        law: `source publications follow receiving inputs and commit order`,
        corrupt: corrupt((result) => {
          result.publications.push({
            order: result.proof.events.optimisticReleased! - 0.5,
            rows: result.cuts.find(
              (cut) => cut.checkpoint === `source settled`,
            )!.source.base,
          })
        }),
      },
      {
        name: `a later failure cannot hide the dependent rejection identity`,
        history: { constructed: dependent.name },
        law: `dependent suffix preserves the deciding failure`,
        corrupt: corrupt((result) => {
          result.sameFailure = false
          result.completed = false
          result.diagnostics.push({
            checkpoint: `later restore`,
            error: { name: `Error`, message: `later failure` },
          })
        }),
      },
      {
        name: `an earlier snapshot cannot reappear after accepted rows publish`,
        history: { constructed: accepted.name },
        law: `source publications follow receiving inputs and commit order`,
        corrupt: corrupt((result) => {
          result.publications.push({
            order:
              result.cuts.find((cut) => cut.checkpoint === `source settled`)!
                .order - 0.1,
            rows: result.cuts[0]!.source.base,
          })
        }),
      },
      {
        name: `a peer must retain the received cursor`,
        history: { constructed: clean.name },
        law: `peer delivery preserves the durable source position`,
        corrupt: corrupt((result) => {
          result.cuts[0]!.peerCursor = `wrong cursor`
        }),
      },
      {
        name: `restoring current rows must return the current token`,
        history: { constructed: clean.name },
        law: `a source-progress read returns the current shared position and evidence`,
        corrupt: corrupt((result) => {
          result.restore = {
            ...(result.restore as object),
            token: `wrong token`,
          }
          result.completed = false
          result.fresh = undefined
          result.diagnostics.push({
            checkpoint: `fresh restore`,
            error: { name: `Error`, message: `later failure` },
          })
        }),
      },
      {
        name: `a source-progress read must return the current compatible evidence`,
        history: { constructed: clean.name },
        law: `a source-progress read returns the current shared position and evidence`,
        corrupt: corrupt((result) => {
          result.restore = {
            ...(result.restore as object),
            compatible: false,
          }
        }),
      },
      {
        name: `fresh Collections must restore the durable cursor`,
        history: { constructed: clean.name },
        law: `fresh sync runs restore the durable source position`,
        corrupt: corrupt((result) => {
          result.fresh!.sourceCursors[0] = `wrong cursor`
        }),
      },
    ],
    timeout: 120_000,
  })
}
