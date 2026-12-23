/**
 * # A stale descriptor's local mutation cannot write a newer schema
 *
 * This oracle owns the persistence promise for an optimistic local mutation of
 * a local-only persisted Collection whose schema descriptor a later factory
 * resolution has replaced, checked at the mutation's `isPersisted` outcome,
 * durable storage and a fresh Collection.
 *
 * ```ts
 * v1.insert(row) // → rejects with PersistedCollectionDurabilityError, storage unchanged, when a newer schema reset storage
 * v1.insert(row) // → persists, or refuses and writes nothing, when the later resolution kept schema 1
 * ```
 *
 * Why can a schema-1 Collection still write after schema 2 resolved? Both
 * Collections share one coordinator, which routes a local mutation by
 * collection ID. On the browser coordinator the elected writer builds the
 * transaction and applies it with the adapter registered for that ID, which
 * is the newest one, so the old descriptor's own schema check never runs.
 * The schema-factory oracle states the same law for source writes: a warmed
 * descriptor rejects after an actual newer-schema reset, and current-schema
 * data stays intact; a same-schema resolution keeps the old descriptor's
 * authority (the persistence README's coordinator contract, its durability
 * failure contract and RFC1659 invariant 7).
 *
 * The history warms a schema-1 Collection with row 1, resolves the current
 * schema through the same real factory and writes row 2 there, then lets the
 * schema-1 Collection insert row 3 or update row 1. The model folds those
 * writes over a storage that a newer schema resets. The driver records the
 * mutation's outcome, the durable rows after it and a fresh current-schema
 * Collection's rows.
 *
 * Limits: one local-only Collection ID, one stale mutation, two schemas and
 * the factories each host supplies. The rejected Collection's later status
 * and its public rows are not judged.
 */
import { fc } from '@fast-check/vitest'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import { withRealHost } from '../../db/tests/real-host-budget'
import type { Observation } from '../../db/tests/oracle-property'
import type { RealHostBudget } from '../../db/tests/real-host-budget'

export type LocalMutationHistory = {
  resolution: `same-schema` | `new-schema`
  mutation: `insert` | `update`
  value: number
}
export type LocalMutationRow = {
  id: number
  v: { stage: number; value: number }
}
export type LocalMutationResult = {
  outcome?:
    | { kind: `fulfilled` }
    | { kind: `rejected`; name: string; durability: boolean }
  durable?: Record<string, LocalMutationRow>
  fresh?: Record<string, LocalMutationRow>
  diagnostics: Array<string>
}

export const localMutationRow = (
  h: LocalMutationHistory,
  id: number,
  stage: number,
): LocalMutationRow => ({ id, v: { stage, value: h.value } })
export const localMutationName = (h: LocalMutationHistory) =>
  `${h.resolution}; stale ${h.mutation}`

/**
 * A newer schema resets storage before its first write, so the stale
 * Collection's row 1 is gone and its mutation must not land. A same-schema
 * resolution keeps storage and the old descriptor's authority, so its
 * mutation persists, or refuses: the schema-1 runtime last observed the
 * stream before the current Collection wrote, so its next position can be
 * taken, and an allocation contradiction permits a named terminal refusal
 * that writes nothing (RFC1659 invariant 7; the README durability contract).
 */
export function localMutationModel(h: LocalMutationHistory) {
  const rows = new Map<number, LocalMutationRow>()
  rows.set(1, localMutationRow(h, 1, 1))
  if (h.resolution === `new-schema`) rows.clear()
  rows.set(2, localMutationRow(h, 2, 2))
  const refused = Object.fromEntries(rows)
  if (h.resolution === `new-schema`)
    return { outcome: `refuses` as const, persisted: refused, refused }
  rows.set(
    h.mutation === `insert` ? 3 : 1,
    localMutationRow(h, h.mutation === `insert` ? 3 : 1, 3),
  )
  return {
    outcome: `persists or refuses` as const,
    persisted: Object.fromEntries(rows),
    refused,
  }
}

const profiles = ([`same-schema`, `new-schema`] as const).flatMap(
  (resolution) =>
    ([`insert`, `update`] as const).map((mutation) => ({
      resolution,
      mutation,
      value: 0,
    })),
)
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

export function checkLocalMutation(
  h: LocalMutationHistory,
  result: LocalMutationResult | undefined,
) {
  // Setup, boundary and cleanup errors land in diagnostics; any of them means
  // the host did not receive the history cleanly.
  if (
    !result?.outcome ||
    !result.durable ||
    !result.fresh ||
    result.diagnostics.length > 0
  )
    return violation(
      `local mutation receiving`,
      JSON.stringify(result),
      `stale local mutation receiving completes`,
    )
  const expected = localMutationModel(h)
  const { outcome } = result
  const refused = outcome.kind === `rejected`
  if (
    (outcome.kind === `rejected` && !outcome.durability) ||
    (!refused && expected.outcome === `refuses`)
  )
    return violation(
      `mutation settled`,
      JSON.stringify({ expected: expected.outcome, actual: outcome }),
      `a stale descriptor's local mutation rejects with a durability error`,
    )
  const durable = refused ? expected.refused : expected.persisted
  if (!same(result.durable, durable))
    return violation(
      `durable after mutation`,
      JSON.stringify({ expected: durable, actual: result.durable }),
      `a stale descriptor's local mutation leaves current-schema storage unchanged`,
    )
  if (!same(result.fresh, durable))
    return violation(
      `fresh current-schema Collection`,
      JSON.stringify({ expected: durable, actual: result.fresh }),
      `a fresh current-schema Collection reads the durable rows`,
    )
  return pass
}

export function registerLocalMutationSchema({
  property,
  owns,
  realHost,
  host,
  receive,
}: {
  property: string
  owns: Array<string>
  /** A real-host receiver's budget (`realHostBudget()`): its bases and, at pull-request size, a covering subset of its constructions and calibrations. Absent for the Node owners, which run in full. */
  realHost?: RealHostBudget
  host: string
  receive: (h: LocalMutationHistory) => Promise<LocalMutationResult>
}) {
  const read = (trace: ReadonlyArray<Observation>) =>
    trace.find(({ checkpoint }) => checkpoint === `local mutation`)?.value as
      LocalMutationResult | undefined
  withRealHost(
    realHost,
    oracleProperty,
  )({
    id: property,
    owns,
    law: {
      statement: `A local-only Collection's optimistic mutation through a schema descriptor that a newer-schema resolution replaced rejects with PersistedCollectionDurabilityError and leaves current-schema storage unchanged; after a same-schema resolution it persists, or refuses with that error and writes nothing.`,
      authority: `The persistence README's coordinator and durability failure contracts and RFC1659 invariant 7, as the schema-factory oracle states them for source writes.`,
      limits: `${host}, one local-only Collection ID, one stale insert or update, two schemas; the rejected Collection's later status and public rows are not judged.`,
    },
    histories: {
      // The constructions reuse these same profile objects.
      arbitrary: fc.record({
        resolution: fc.noShrink(
          fc.constantFrom<LocalMutationHistory[`resolution`]>(
            `same-schema`,
            `new-schema`,
          ),
        ),
        mutation: fc.noShrink(
          fc.constantFrom<LocalMutationHistory[`mutation`]>(`insert`, `update`),
        ),
        value: fc.integer({ min: -100, max: 100 }),
      }),
      fixedSeeds: [2220053],
      runs: 6,
      states: profiles.map(localMutationName),
      constructed: profiles.map((profile) => ({
        name: localMutationName(profile),
        enters: [localMutationName(profile)],
        build: (h: LocalMutationHistory): LocalMutationHistory => ({
          ...h,
          ...profile,
        }),
      })),
    },
    model: localMutationModel,
    driver: async (h, observe) => {
      observe(`local mutation`, await receive(h))
    },
    check: (h, trace) => checkLocalMutation(h, read(trace)),
    reached: (h, trace) => {
      const result = read(trace)
      return result?.outcome && result.durable && result.fresh
        ? [localMutationName(h)]
        : []
    },
    calibrations: [
      {
        name: `a receiving diagnostic cannot pass`,
        history: { constructed: `same-schema; stale insert` },
        law: `stale local mutation receiving completes`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `local mutation`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as LocalMutationResult),
                    diagnostics: [`cleanup: Error: host close failed`],
                  },
                }
              : entry,
          ),
      },
      {
        name: `a stale insert cannot report success`,
        history: { constructed: `new-schema; stale insert` },
        law: `a stale descriptor's local mutation rejects with a durability error`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `local mutation`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as LocalMutationResult),
                    outcome: { kind: `fulfilled` },
                  },
                }
              : entry,
          ),
      },
      {
        name: `a stale update cannot reach durable storage`,
        history: { constructed: `new-schema; stale update` },
        law: `a stale descriptor's local mutation leaves current-schema storage unchanged`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `local mutation`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as LocalMutationResult),
                    durable: {
                      ...(entry.value as LocalMutationResult).durable,
                      1: { id: 1, v: { stage: 3, value: 0 } },
                    },
                  },
                }
              : entry,
          ),
      },
    ],
    timeout: 60_000,
  })
}
