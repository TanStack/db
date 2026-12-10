import { fc } from '@fast-check/vitest'
import { oracleFixedSeed } from './oracle-config.js'
import type { ReplayRow } from './collection-subscription-replay-support.js'

/**
 * The replay scenario grammar of
 * collection-subscription-replay-oracle.property.test.ts: source rows,
 * logical demands, replay attempts, settlement order, release points, and
 * later source actions. That file holds the law, the reducers that compute
 * the expected publications, and the production driver. This module holds
 * only the scenario records and their arbitraries, so the grammar census in
 * collection-subscription-replay.test.ts samples the same grammar. It
 * registers no tests.
 */

export type ReplayDemandId = ReplayRow[`id`]

export type ReplayLoad = {
  demandId: ReplayDemandId
  rows: ReadonlyArray<ReplayRow>
  outcome: `resolve` | `reject`
  writeBeforeSettlement?: boolean
}

type ReplayAttempt = {
  loads: ReadonlyArray<ReplayLoad>
}

export type SourceAction =
  | { type: `put`; row: ReplayRow }
  | { type: `delete`; id: ReplayRow[`id`] }
  | { type: `request`; demandId: ReplayDemandId }

export type ReplayScenario = {
  initialRows: ReadonlyArray<ReplayRow>
  demandIds: ReadonlyArray<ReplayDemandId>
  attempts: ReadonlyArray<ReplayAttempt>
  settlementOrder: ReadonlyArray<number>
  settlementPhases: ReadonlyArray<number>
  releaseOnLastAttempt?: ReplayDemandId
  afterSettlement: ReadonlyArray<SourceAction>
}

// Values include -0, a distinct row value from 0 (maintainer decision,
// 2026-10-29), so a replay can replace a row that differs only by a zero's
// sign.
const replayValue = fc.oneof(fc.integer({ min: -2, max: 2 }), fc.constant(-0))

export const rowArbitrary: fc.Arbitrary<ReplayRow> = fc.record({
  id: fc.constantFrom(`one` as const, `two` as const),
  value: replayValue,
})

export const rowsArbitrary = fc.uniqueArray(rowArbitrary, {
  minLength: 0,
  maxLength: 2,
  selector: ({ id }) => id,
})

function replayLoadArbitrary(
  demandId: ReplayDemandId,
): fc.Arbitrary<ReplayLoad> {
  return fc.record({
    demandId: fc.constant(demandId),
    rows: fc
      .option(replayValue, { nil: undefined })
      .map((value) => (value === undefined ? [] : [{ id: demandId, value }])),
    outcome: fc.constantFrom(`resolve` as const, `reject` as const),
    writeBeforeSettlement: fc.boolean(),
  })
}

function sourceActionArbitrary(
  demandIds: ReadonlyArray<ReplayDemandId>,
): fc.Arbitrary<SourceAction> {
  return fc.oneof(
    fc
      .tuple(fc.constantFrom(...demandIds), replayValue)
      .map(([id, value]) => ({ type: `put` as const, row: { id, value } })),
    fc
      .constantFrom(...demandIds)
      .map((id) => ({ type: `delete` as const, id })),
  )
}

export const replayScenarioArbitrary: fc.Arbitrary<ReplayScenario> = fc
  .uniqueArray(fc.constantFrom<ReplayDemandId>(`one`, `two`), {
    minLength: 1,
    maxLength: 2,
  })
  .chain((demandIds) =>
    fc
      .record({
        initialRows: rowsArbitrary,
        attempts: fc.array(
          fc
            .tuple(
              ...demandIds.map((demandId) => replayLoadArbitrary(demandId)),
            )
            .map((loads) => ({ loads })),
          { minLength: 1, maxLength: 3 },
        ),
        releaseOnLastAttempt: fc.option(fc.constantFrom(...demandIds), {
          nil: undefined,
        }),
      })
      .chain(({ initialRows, attempts, releaseOnLastAttempt }) => {
        const replayCount = attempts.length * demandIds.length
        const lastAttemptIndex = attempts.length - 1
        return fc
          .record({
            settlementOrder: fc.shuffledSubarray(
              Array.from({ length: replayCount }, (_, index) => index),
              { minLength: replayCount, maxLength: replayCount },
            ),
            rawSettlementPhases: fc.array(
              fc.integer({ min: 0, max: lastAttemptIndex }),
              { minLength: replayCount, maxLength: replayCount },
            ),
            afterSettlement:
              releaseOnLastAttempt === undefined
                ? fc.array(sourceActionArbitrary(demandIds), {
                    minLength: 0,
                    maxLength: 3,
                  })
                : fc
                    .tuple(
                      fc.constant<SourceAction>({
                        type: `request`,
                        demandId: releaseOnLastAttempt,
                      }),
                      fc.array(sourceActionArbitrary(demandIds), {
                        minLength: 0,
                        maxLength: 2,
                      }),
                    )
                    .map(([request, actions]) => [request, ...actions]),
          })
          .map(({ settlementOrder, rawSettlementPhases, afterSettlement }) => ({
            initialRows,
            demandIds,
            attempts,
            settlementOrder,
            settlementPhases: rawSettlementPhases.map((phase, replayIndex) =>
              Math.max(phase, Math.floor(replayIndex / demandIds.length)),
            ),
            releaseOnLastAttempt,
            afterSettlement,
          }))
      }),
  )

/**
 * The fixed-seed sample of the grammar census in
 * collection-subscription-replay.test.ts. The census asserts that this sample
 * holds shared, failed, stale, released, and post-replay histories. Its seed
 * and run budget stay here, in a module that the oracle imports, so the run
 * budget check still tracks them.
 */
export function sampleReplayGrammarCensus(): Array<ReplayScenario> {
  return fc.sample(
    replayScenarioArbitrary,
    oracleFixedSeed(1755, { numRuns: 300 }),
  )
}

/** The signed-zero campaign needs context-free reconstruction for fresh
 * constructed histories. The ordinary grammar above uses chain. This record
 * carries the same bounded choices before decoding their dependencies:
 * a permutation of six slots restricts to every smaller settlement order;
 * clamped phases cover every legal phase of each attempt; unused demand/load
 * slots disappear. The inverse restores those unused slots canonically.
 * Thus reconstruction changes representation, not the replay language.
 */
const replayLoadDataArbitrary = fc.record({
  value: fc.option(replayValue, { nil: undefined }),
  outcome: fc.constantFrom(`resolve` as const, `reject` as const),
  writeBeforeSettlement: fc.boolean(),
})
const replayCarrierArbitrary = fc.record({
  initialRows: rowsArbitrary,
  first: fc.constantFrom<ReplayDemandId>(`one`, `two`),
  twoDemands: fc.boolean(),
  attempts: fc.array(
    fc.tuple(replayLoadDataArbitrary, replayLoadDataArbitrary),
    {
      minLength: 1,
      maxLength: 3,
    },
  ),
  order: fc.shuffledSubarray([0, 1, 2, 3, 4, 5], {
    minLength: 6,
    maxLength: 6,
  }),
  phases: fc.array(fc.integer({ min: 0, max: 2 }), {
    minLength: 6,
    maxLength: 6,
  }),
  release: fc.option(fc.constantFrom(0 as const, 1 as const), {
    nil: undefined,
  }),
  actions: fc.array(
    fc.record({
      type: fc.constantFrom(`put` as const, `delete` as const),
      demand: fc.constantFrom(0 as const, 1 as const),
      value: replayValue,
    }),
    { maxLength: 3 },
  ),
})
type ReplayCarrier =
  typeof replayCarrierArbitrary extends fc.Arbitrary<infer T> ? T : never

function decodeReplayCarrier(carrier: ReplayCarrier): ReplayScenario {
  const demandIds: Array<ReplayDemandId> = carrier.twoDemands
    ? [carrier.first, carrier.first === `one` ? `two` : `one`]
    : [carrier.first]
  const attempts = carrier.attempts.map((pair) => ({
    loads: demandIds.map((demandId, index) => ({
      demandId,
      rows:
        pair[index]!.value === undefined
          ? []
          : [{ id: demandId, value: pair[index]!.value }],
      outcome: pair[index]!.outcome,
      writeBeforeSettlement: pair[index]!.writeBeforeSettlement,
    })),
  }))
  const count = attempts.length * demandIds.length
  const releaseOnLastAttempt =
    carrier.release === undefined
      ? undefined
      : demandIds[carrier.release % demandIds.length]
  const actions: Array<SourceAction> = carrier.actions
    .slice(0, releaseOnLastAttempt === undefined ? 3 : 2)
    .map((action) =>
      action.type === `delete`
        ? { type: `delete`, id: demandIds[action.demand % demandIds.length]! }
        : {
            type: `put`,
            row: {
              id: demandIds[action.demand % demandIds.length]!,
              value: action.value,
            },
          },
    )
  return {
    initialRows: carrier.initialRows,
    demandIds,
    attempts,
    settlementOrder: carrier.order.filter((index) => index < count),
    settlementPhases: carrier.phases
      .slice(0, count)
      .map((phase, index) =>
        Math.max(
          Math.min(phase, attempts.length - 1),
          Math.floor(index / demandIds.length),
        ),
      ),
    releaseOnLastAttempt,
    afterSettlement:
      releaseOnLastAttempt === undefined
        ? actions
        : [{ type: `request`, demandId: releaseOnLastAttempt }, ...actions],
  }
}

function encodeReplayScenario(value: unknown): ReplayCarrier {
  if (typeof value !== `object` || value === null)
    throw new Error(`Expected a replay history`)
  const history = value as ReplayScenario
  const demands = history.demandIds
  if (
    !Array.isArray(demands) ||
    demands.length < 1 ||
    demands.length > 2 ||
    new Set(demands).size !== demands.length
  )
    throw new Error(`Invalid replay demands`)
  const count = history.attempts.length * demands.length
  if (
    history.settlementOrder.length !== count ||
    new Set(history.settlementOrder).size !== count ||
    history.settlementOrder.some((index) => index < 0 || index >= count)
  )
    throw new Error(`Invalid replay settlement order`)
  if (
    history.settlementPhases.length !== count ||
    history.settlementPhases.some(
      (phase, index) =>
        phase < Math.floor(index / demands.length) ||
        phase >= history.attempts.length,
    )
  )
    throw new Error(`Invalid replay settlement phase`)
  const loadData = (load?: ReplayLoad) => ({
    value: load?.rows[0]?.value,
    outcome: load?.outcome ?? (`resolve` as const),
    writeBeforeSettlement: load?.writeBeforeSettlement ?? false,
  })
  const release = history.releaseOnLastAttempt
  if (release !== undefined && !demands.includes(release))
    throw new Error(`Invalid released demand`)
  const suffix =
    release === undefined
      ? history.afterSettlement
      : history.afterSettlement.slice(1)
  if (
    release !== undefined &&
    (history.afterSettlement[0]?.type !== `request` ||
      history.afterSettlement[0].demandId !== release)
  )
    throw new Error(`Missing released-demand reacquisition`)
  if (suffix.length > (release === undefined ? 3 : 2))
    throw new Error(`Invalid replay source suffix`)
  return {
    initialRows: [...history.initialRows],
    first: demands[0]!,
    twoDemands: demands.length === 2,
    attempts: history.attempts.map(({ loads }) => {
      if (
        loads.length !== demands.length ||
        loads.some(
          (load, index) =>
            load.demandId !== demands[index] ||
            load.rows.length > 1 ||
            load.rows.some(({ id }) => id !== load.demandId),
        )
      )
        throw new Error(`Invalid replay load partition`)
      return [loadData(loads[0]), loadData(loads[1])]
    }),
    order: [
      ...history.settlementOrder,
      ...[0, 1, 2, 3, 4, 5].filter((index) => index >= count),
    ],
    phases: [
      ...history.settlementPhases,
      ...Array.from({ length: 6 - count }, () => 0),
    ],
    release:
      release === undefined ? undefined : (demands.indexOf(release) as 0 | 1),
    actions: suffix.map((action) => {
      if (action.type === `request`)
        throw new Error(`Unexpected replay reacquisition`)
      const demand = demands.indexOf(
        action.type === `put` ? action.row.id : action.id,
      )
      if (demand < 0) throw new Error(`Source action names an inactive demand`)
      return {
        type: action.type,
        demand: demand as 0 | 1,
        value: action.type === `put` ? action.row.value : 0,
      }
    }),
  }
}

export const reconstructibleReplayScenarioArbitrary: fc.Arbitrary<ReplayScenario> =
  replayCarrierArbitrary.map(decodeReplayCarrier, encodeReplayScenario)
