/**
 * The finite grammars, the nullable-order model and its palette, and the
 * initial-settlement model and check of
 * `ordered-lifecycle-oracle.property.test.ts` were moved unchanged so that the
 * grammar and model checks in `ordered-lifecycle-model.test.ts` can read
 * them. That oracle file states the law and its authority. This module
 * registers no tests. Its cleanup/restart plan and independent window
 * expectation additionally serve that existing generated lifecycle campaign.
 */
import { isDeepStrictEqual } from 'node:util'
import { expect } from 'vitest'
import { fc } from '@fast-check/vitest'
import { fullSourceFeatures } from './ordered-lifecycle-support.js'
import { numericWindowExpectation } from './pagination-model-oracle.js'
import type {
  NumericWindowOptions,
  PaginationWindow,
} from './pagination-model-oracle.js'
import { rejectAt } from './ordered-comparison-oracle.js'
import type {
  InitialSettlementObservation,
  InitialSettlementShape,
} from './ordered-lifecycle-support.js'

export type OrderTerm = { direction: `asc` | `desc`; nulls: `first` | `last` }
export type AcquisitionPath = `page` | `prefix` | `boundary` | `full-source`
// The controlled providerResponse gate models a provider response, not the
// loadSubset result. Both delivery schedules await establishing applied receipts
// before acquisition fulfillment; only their order around this response differs.
export type Scenario = {
  acquisitionPath: AcquisitionPath
  delivery: `before-provider-response` | `after-provider-response`
  window: `keep` | `widen`
  outcome: `resolve` | `reject` | `abort-error`
  syncRun: `retain` | `restart`
  barrier: `initial` | `replay`
  rankOffset?: number
  rankStep?: number
  nullable?: { primary: OrderTerm; secondary: OrderTerm }
  repair?: boolean
  /** Physical permutation only after every actual requested order term ties. */
  providerTieOrder?: `ascending-key` | `descending-key`
}

/**
 * A second receiving history accompanies every original lifecycle history.
 * Its numeric coordinates project the same generated offset and step into
 * finite source rows and small authored windows; no extra random draw replaces
 * an old history. Both partial-field orientations run on fresh collections.
 */
export type DeferredWindowRestartPlan = {
  omitted: `offset` | `limit`
  rows: Array<{ id: number; rank: number }>
  initial: PaginationWindow
  oldDeferred: NumericWindowOptions
  replacement: PaginationWindow
  partial: NumericWindowOptions
}

export function deferredWindowRestartPlan(
  scenario: Scenario,
  omitted: DeferredWindowRestartPlan[`omitted`],
): DeferredWindowRestartPlan {
  const offset = scenario.rankOffset ?? 0
  const magnitude = Math.abs(offset)
  const step = scenario.rankStep ?? 1
  return {
    omitted,
    rows: Array.from({ length: 12 + (magnitude % 13) }, (_, index) => ({
      id: index + 1,
      rank: offset + step * (index + 1),
    })),
    initial: { offset: magnitude % 2, limit: 1 + (step % 3) },
    oldDeferred:
      omitted === `limit`
        ? { limit: 1 + ((step + 2) % 6) }
        : { offset: (magnitude + 1) % 4 },
    replacement: { offset: magnitude % 4, limit: 1 + (step % 6) },
    partial:
      omitted === `limit`
        ? { offset: Math.floor(magnitude / 4) % 6 }
        : { limit: 1 + (Math.floor(magnitude / 4) % 6) },
  }
}

/**
 * Atomic publication gives each admitted partial call the newest requested
 * bounds. Cleanup retires the old call; its later rejection cannot change the
 * replacement call's inherited field. The numeric model independently admits
 * each authored window; sort/slice judges the final public rows.
 */
export function deferredWindowRestartExpectation(
  plan: DeferredWindowRestartPlan,
): {
  initialRows: Array<{ id: number; rank: number }>
  window: PaginationWindow
  rows: Array<{ id: number; rank: number }>
} {
  const apply = (initial: PaginationWindow, bounds: NumericWindowOptions) =>
    numericWindowExpectation({
      ranks: plan.rows.map(({ rank }) => rank),
      initialOffset: initial.offset,
      initialLimit: initial.limit,
      bounds,
    }).window
  const replacement = apply(plan.initial, plan.replacement)
  const window = apply(replacement, plan.partial)
  const ordered = [...plan.rows].sort((left, right) => left.rank - right.rank)
  return {
    initialRows: ordered.slice(
      plan.initial.offset,
      plan.initial.offset + plan.initial.limit,
    ),
    window,
    rows: ordered.slice(window.offset, window.offset + window.limit),
  }
}

export const deferredWindowRestartStates = [
  `old replay rejection preserves requested limit`,
  `old replay rejection preserves requested offset`,
] as const

// Both wider replacement bounds and a different replacement offset survive
// shrinking; every other original lifecycle coordinate stays in the product.
export const deferredWindowRestartConstructions =
  deferredWindowRestartStates.map((state, index) => ({
    name: state,
    enters: [state],
    build: (base: Scenario): Scenario => {
      const magnitude = Math.abs(base.rankOffset ?? 0)
      const bucket = Math.min(249, Math.floor(magnitude / 4))
      return {
        ...base,
        window: index === 0 ? `keep` : `widen`,
        rankOffset:
          ((base.rankOffset ?? 0) < 0 ? -1 : 1) *
          (bucket * 4 + 2 + (magnitude % 2)),
        rankStep: 3 + ((base.rankStep ?? 1) % 3),
      }
    },
  }))

export function compareNullable(
  left: unknown,
  right: unknown,
  term: OrderTerm,
): number {
  if (left === right) return 0
  if (left === null) return term.nulls === `first` ? -1 : 1
  if (right === null) return term.nulls === `first` ? 1 : -1
  if (typeof left !== `number` || typeof right !== `number`)
    throw new Error(`numeric/null palette only`)
  return (left < right ? -1 : 1) * (term.direction === `asc` ? 1 : -1)
}

// This fixed nine-row palette is a second formulation of the nullable order.
// Primary groups are null, -2, +2; each group has secondary null, +2, -2.
// The table states the expected group order without calling compareNullable.
// Each unique ID occurs once. This checks the full ID order; the warm zero-window
// witness and lifecycle result checks own emptiness and row payloads.
export function expectedNullablePaletteIds(
  primary: OrderTerm,
  secondary: OrderTerm,
): Array<number> {
  const primaryGroups = {
    'first/asc': [0, 1, 2],
    'first/desc': [0, 2, 1],
    'last/asc': [1, 2, 0],
    'last/desc': [2, 1, 0],
  } as const
  const secondaryPositions = {
    'first/asc': [0, 2, 1],
    'first/desc': [0, 1, 2],
    'last/asc': [2, 1, 0],
    'last/desc': [1, 2, 0],
  } as const
  return primaryGroups[`${primary.nulls}/${primary.direction}`].flatMap(
    (group) =>
      secondaryPositions[`${secondary.nulls}/${secondary.direction}`].map(
        (position) => 3 * group + position + 1,
      ),
  )
}

/**
 * The nullable reference order, compareNullable over the nine-row palette with
 * ties by ID, must list IDs in the order that expectedNullablePaletteIds states
 * for these term directions and null placements. The palette is written as a
 * table, so this comparison is the refinement check of the reference against it.
 */
export function expectNullableOrderMatchesPalette(
  primary: OrderTerm,
  secondary: OrderTerm,
): void {
  const rows = Array.from({ length: 9 }, (_, index) => ({
    id: index + 1,
    primary: [null, -2, 2][Math.floor(index / 3)]!,
    secondary: [null, 2, -2][index % 3]!,
  }))
  const actual = [...rows]
    .sort(
      (a, b) =>
        compareNullable(a.primary, b.primary, primary) ||
        compareNullable(a.secondary, b.secondary, secondary) ||
        a.id - b.id,
    )
    .map(({ id }) => id)
  expect(actual).toEqual(expectedNullablePaletteIds(primary, secondary))
}

export const acquisitionPaths: ReadonlyArray<AcquisitionPath> = [
  `page`,
  `prefix`,
  `boundary`,
  `full-source`,
]

export function expectedInitialSettlementObservation(
  settlement: InitialSettlementShape,
): InitialSettlementObservation {
  return settlement === `synchronous`
    ? { rows: [1, 2], status: `ready` }
    : { rows: [], status: `loading` }
}

export function assertInitialSettlementObservation(
  observed: InitialSettlementObservation,
  settlement: InitialSettlementShape,
  options?: { allowColdLoaderAsync?: boolean },
): void {
  const expected = expectedInitialSettlementObservation(settlement)
  if (isDeepStrictEqual(observed, expected)) return
  if (
    options?.allowColdLoaderAsync &&
    settlement === `synchronous` &&
    isDeepStrictEqual(observed, expectedInitialSettlementObservation(`promise`))
  ) {
    return
  }
  // This is the existing independent mismatch, not a production error catch.
  rejectAt(
    `initial ordered settlement: public window at initiating call`,
    new Error(
      `Expected ${JSON.stringify(expected)}, received ${JSON.stringify(observed)}`,
    ),
  )
}

export const initialSettlementCells = ([`eager`, `off`] as const).flatMap(
  (autoIndex) =>
    ([`synchronous`, `promise`] as const).map((settlement) => ({
      autoIndex,
      settlement,
    })),
)

export const lifecycleProductCells: Array<Scenario> = acquisitionPaths.flatMap(
  (acquisitionPath) =>
    ([`before-provider-response`, `after-provider-response`] as const).flatMap(
      (delivery) =>
        ([`keep`, `widen`] as const).flatMap((window) =>
          ([`resolve`, `reject`, `abort-error`] as const).flatMap((outcome) =>
            ([`retain`, `restart`] as const).flatMap((syncRun) =>
              ([`initial`, `replay`] as const).map((barrier) => ({
                acquisitionPath,
                delivery,
                window,
                outcome,
                syncRun,
                barrier,
              })),
            ),
          ),
        ),
    ),
)

export const initialFallbackCells = ([`eager`, `off`] as const).flatMap(
  (autoIndex) =>
    ([`synchronous`, `promise`] as const).flatMap((settlement) =>
      ([`distinct`, `tied`] as const).map((order) => ({
        autoIndex,
        settlement,
        order,
      })),
    ),
)

export const nullableLifecycleCells: Array<Scenario> = (
  [`first`, `last`] as const
)
  .flatMap((primaryNulls) =>
    ([`first`, `last`] as const).flatMap((secondaryNulls) =>
      ([`prefix`, `boundary`] as const).flatMap((acquisitionPath) =>
        ([`resolve`, `repair`, `restart`] as const).map(
          (mode) =>
            ({
              nullable: {
                primary: { direction: `asc`, nulls: primaryNulls },
                secondary: { direction: `desc`, nulls: secondaryNulls },
              },
              acquisitionPath:
                acquisitionPath === `boundary` && primaryNulls === `first`
                  ? `full-source`
                  : acquisitionPath,
              delivery: `before-provider-response`,
              window: `widen`,
              outcome: mode === `repair` ? `reject` : `resolve`,
              syncRun: mode === `restart` ? `restart` : `retain`,
              barrier: mode === `repair` ? `replay` : `initial`,
              repair: mode === `repair`,
            }) as const,
        ),
      ),
    ),
  )
  // Null-leading completion acquires full source and retires its prefix.
  // Replay can hold that full demand, but cannot target the retired prefix.
  .filter(
    (scenario) =>
      !(
        scenario.nullable.primary.nulls === `first` &&
        scenario.acquisitionPath === `prefix` &&
        scenario.repair
      ),
  )
export const nullableDirectionCells = ([`asc`, `desc`] as const).flatMap(
  (primaryDirection) =>
    ([`asc`, `desc`] as const).map((secondaryDirection) => ({
      primaryDirection,
      secondaryDirection,
    })),
)

export const nullableLifecycleArbitrary = fc
  .record({
    scenario: fc.constantFrom(...nullableLifecycleCells),
    primaryDirection: fc.constantFrom(`asc` as const, `desc` as const),
    secondaryDirection: fc.constantFrom(`asc` as const, `desc` as const),
    rankOffset: fc.integer({ min: -20, max: 20 }),
    rankStep: fc.integer({ min: 1, max: 5 }),
  })
  .map(
    ({
      scenario,
      primaryDirection,
      secondaryDirection,
      rankOffset,
      rankStep,
    }): Scenario => ({
      ...scenario,
      rankOffset,
      rankStep,
      nullable: {
        primary: {
          ...scenario.nullable!.primary,
          direction: primaryDirection,
        },
        secondary: {
          ...scenario.nullable!.secondary,
          direction: secondaryDirection,
        },
      },
    }),
  )

export const fullSourceSettlementCells = fullSourceFeatures.flatMap((feature) =>
  ([`synchronous`, `promise`] as const).map((settlement) => ({
    feature,
    settlement,
  })),
)
