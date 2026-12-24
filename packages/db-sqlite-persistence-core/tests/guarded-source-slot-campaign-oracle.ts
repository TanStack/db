/**
 * This oracle owns the promise that guarded acceptance names a complete durable
 * source result, checked on each host's durable rows and acceptance outcome.
 * Each host that registers it names the production code it owns in its own
 * `owns` list.
 *
 * ```ts
 * an occupied-slot allocation fault                            // → applies its unseen successor correctly or rejects before candidate acceptance
 * an exact replay or a duplicate at the same complete position // → is idempotent
 * ```
 *
 * Register the guarded source-slot owner's shared judgment on a named host.
 */
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import { withRealHost } from '../../db/tests/real-host-budget'
import {
  guardCollisionConstructions,
  guardCollisionHistory,
  guardCollisionState,
  guardedSlotModel,
} from './guarded-source-slot-oracle'
import type { Observation } from '../../db/tests/oracle-property'
import type {
  GuardCollisionHistory,
  GuardCollisionResult,
} from './guarded-source-slot-oracle'
import type { RealHostBudget } from '../../db/tests/real-host-budget'

const sameRows = (
  left: ReadonlyArray<{ id: string; value: number }>,
  right: ReadonlyArray<{ id: string; value: number }>,
) => {
  const ordered = (rows: typeof left) =>
    [...rows].sort((a, b) => a.id.localeCompare(b.id))
  return JSON.stringify(ordered(left)) === JSON.stringify(ordered(right))
}

export function registerGuardedSourceSlot(
  receive: (history: GuardCollisionHistory) => Promise<GuardCollisionResult>,
  options: { id: string; owns: Array<string>; realHost?: RealHostBudget },
) {
  withRealHost(
    options.realHost,
    oracleProperty,
  )({
    id: options.id,
    law: {
      statement: `Guarded acceptance names a complete durable source result; an explicit occupied-slot allocation fault either applies its unseen successor correctly or rejects before candidate acceptance, while exact replay and same-complete-position duplicates stay idempotent.`,
      authority: `RFC #1659 invariant 7 in persisted-oracle.test.ts; glossary source progress token; AGENTS.md Separate Valid Edge Cases from Contract Contradictions; the November 25 source-publication contract in issue-2209-investigation.md.`,
      limits: `Eager source Collections and serialized real SQLite. Existing independent-allocator successor cases remain diagnostic. coordinatorFault is a malformed allocated position after a legal provider prefix, not supported multi-owner allocation. One exact replay, same-complete-position duplicate, same/new-key or metadata-only successor and fresh lawful continuation/reopen; no error code, same-run recovery, token ordering, Browser election, Electron, transport, optimism, or SDK claim.`,
    },
    owns: options.owns,
    histories: {
      arbitrary: guardCollisionHistory,
      fixedSeeds: [50077],
      runs: 12,
      states: guardCollisionConstructions.flatMap(({ enters }) => enters),
      constructed: guardCollisionConstructions,
    },
    model: guardedSlotModel,
    driver: async (history, observe) => {
      observe(
        `guarded conflicting receipt and later use`,
        await receive(history),
      )
    },
    check: (history, trace, expected) => {
      const actual = trace[0]?.value as GuardCollisionResult | undefined
      if (!actual)
        return violation(
          `guarded source receipt`,
          `Missing native receiver observation`,
        )
      if (!actual.sameSlot || !actual.differentId)
        return violation(
          `guard collision premise`,
          `The receiving path did not send different IDs at the same occupied slot`,
          `guard collision reach`,
        )
      if (
        expected.duplicate &&
        (actual.receipt !== `fulfilled` ||
          JSON.stringify(actual.conflictingRows) !==
            JSON.stringify([expected.first]) ||
          actual.conflictingPublications.some(
            (rows) => JSON.stringify(rows) !== JSON.stringify([expected.first]),
          ))
      )
        return violation(
          `duplicate source receipt`,
          `A different transaction ID for the same complete source result lost idempotent acknowledgement`,
          `guarded slot identity`,
        )
      if (history.coordinatorFault) {
        const fault = actual.allocationFault
        if (!fault?.injected || !fault.inputHadFreshPosition)
          return violation(
            `guard collision premise`,
            `A fresh source position was not replaced by the malformed occupied position`,
            `guard collision reach`,
          )
        // The receipt chooses between two independently authored results.
        // A fulfilled receipt owes complete R, including its durable token;
        // rejection owes unchanged Q and no publication of the candidate.
        const accepted = actual.receipt === `fulfilled`
        const atReceipt = accepted ? expected.successor : [expected.first]
        const token = accepted ? expected.nextToken : `head`
        if (
          !sameRows(actual.firstRows, [expected.first]) ||
          !sameRows(actual.conflictingRows, atReceipt) ||
          !sameRows(actual.durableAtConflict, atReceipt) ||
          actual.durableToken !== token ||
          actual.conflictingPublications.some(
            (rows) =>
              !sameRows(rows, [expected.first]) &&
              !(accepted && sameRows(rows, atReceipt)),
          ) ||
          !fault.firstIdPresent ||
          (accepted &&
            !expected.duplicate &&
            (!fault.candidateIdPresent ||
              fault.durableVersionAfter <= fault.durableVersionBefore)) ||
          (!accepted &&
            (fault.durableVersionAfter !== fault.durableVersionBefore ||
              fault.journalCountAfter !== fault.journalCountBefore))
        )
          return violation(
            `guarded source receipt`,
            `A ${actual.receipt} guarded receipt disagrees with its complete durable/public source result: ${JSON.stringify(actual)}`,
            `truthful guarded acceptance`,
          )
        if (
          !actual.laterReceipt ||
          !sameRows(actual.reopenedRows, [...atReceipt, expected.later]) ||
          fault.laterToken !== `later-head`
        )
          return violation(
            `guarded later use and reopen`,
            `A fresh lawful successor lost the receipt-selected durable branch`,
            `guarded slot continuation`,
          )
      }
      if (
        expected.duplicate &&
        (JSON.stringify(actual.firstRows) !==
          JSON.stringify([expected.first]) ||
          JSON.stringify(actual.durableAtConflict) !==
            JSON.stringify([expected.first]) ||
          actual.durableToken !== `head`)
      )
        return violation(
          `duplicate source durable cut`,
          `Duplicate source delivery changed the established durable/public result`,
          `guarded slot identity`,
        )
      if (
        !actual.exactReplay ||
        (expected.duplicate &&
          (!actual.laterReceipt ||
            JSON.stringify(actual.reopenedRows) !==
              JSON.stringify([expected.first, expected.later])))
      )
        return violation(
          `guarded later use and reopen`,
          `Exact replay or a later matching-predecessor write lost its durable result`,
          `guarded slot continuation`,
        )
      if (actual.cleanupErrors?.length)
        return violation(
          `guarded receiver cleanup`,
          actual.cleanupErrors.join(`; `),
          `guarded receiver cleanup`,
        )
      if (actual.reached !== guardCollisionState(history))
        return violation(
          `guard collision reach`,
          `Missing the authored collision profile`,
          `guard collision reach`,
        )
      return pass
    },
    reached: (_history, trace) =>
      (trace[0]?.value as GuardCollisionResult | undefined)?.reached
        ? [(trace[0]!.value as GuardCollisionResult).reached]
        : [],
    calibrations: [
      ...guardCollisionConstructions.map((construction) => ({
        name: `guarded source cannot omit ${construction.name}`,
        history: { constructed: construction.name },
        law: `guard collision reach`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((point) => ({
            ...point,
            value: {
              ...(point.value as GuardCollisionResult),
              reached: undefined,
            },
          })),
      })),
      {
        name: `a duplicate complete source result cannot lose acknowledgement`,
        history: { constructed: guardCollisionConstructions[0]!.name },
        law: `guarded slot identity`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((point) => ({
            ...point,
            value: {
              ...(point.value as GuardCollisionResult),
              receipt: `rejected`,
            },
          })),
      },
      {
        name: `an occupied slot cannot acknowledge an unapplied successor`,
        history: {
          constructed: `coordinator slot reuse: same-key successor with matching predecessor`,
        },
        law: `truthful guarded acceptance`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((point) => {
            const actual = point.value as GuardCollisionResult
            return {
              ...point,
              value: {
                ...actual,
                receipt: `fulfilled`,
                durableAtConflict: actual.firstRows,
                durableToken: `head`,
              },
            }
          }),
      },
      {
        name: `a refused successor cannot publish its candidate`,
        history: {
          constructed: `coordinator slot reuse: same-key successor with matching predecessor`,
        },
        law: `truthful guarded acceptance`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((point) => {
            const actual = point.value as GuardCollisionResult
            return {
              ...point,
              value: {
                ...actual,
                receipt: `rejected`,
                conflictingPublications: [
                  ...actual.conflictingPublications,
                  actual.firstRows.map((row) => ({
                    ...row,
                    value: row.value + 1,
                  })),
                ],
              },
            }
          }),
      },
    ],
  })
}
