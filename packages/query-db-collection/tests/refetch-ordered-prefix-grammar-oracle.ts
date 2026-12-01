import fc from 'fast-check'
import { heldExhaustionState } from './refetch-ordered-prefix-driver-oracle'
import {
  callbackThrewAfterReportApplicationState,
  heldReportGuardState,
  orderedReportApplicationState,
  rejectedReportApplicationState,
  unheldReportGuardState,
} from './refetch-ordered-prefix-report-oracle'
import type {
  HeldReportGuardCase,
  OrderedReportApplicationCase,
  ReportApplicationFault,
} from './refetch-ordered-prefix-report-oracle'
import type { Case, Command } from './refetch-ordered-prefix-driver-oracle'

// The structural page-end histories of refetch-ordered-prefix-oracle.test.ts.
// Each history names the page width and offset, the hold regime (a delete or
// an update of the boundary row, a delete of another row, or no hold), and
// whether the boundary moves earlier or later. The oracle builds each with
// `pageEndCase` and runs it through its shared driver and comparison. This
// module registers no tests; the grammar-size check is in
// refetch-ordered-prefix.test.ts.
export type PageEndStructuralHistory = {
  limit: 1 | 2 | 3
  offset: 0 | 1
  hold: `delete` | `update` | `other-delete` | `none`
  direction: `earlier` | `later`
}

export const pageEndStructuralHistories: Array<PageEndStructuralHistory> = (
  [1, 2, 3] as const
).flatMap((limit) =>
  ([0, 1] as const).flatMap((offset) =>
    ([`delete`, `update`, `other-delete`, `none`] as const).flatMap((hold) =>
      ([`earlier`, `later`] as const).map((direction) => ({
        limit,
        offset,
        hold,
        direction,
      })),
    ),
  ),
)

// A delete hold whose boundary moves earlier must report and repair its gap
// at every width and offset.
export const pageEndStructuralStates = [1, 2, 3].flatMap((limit) =>
  [0, 1].map((offset) => `delete-held gap width ${limit} offset ${offset}`),
)

export const ids = fc.integer({ min: 0, max: 7 })
export const ranks = fc.integer({ min: 0, max: 5 })

export const flip: fc.Arbitrary<Command> = fc.record({
  type: fc.constant(`flip` as const),
  id: ids,
})
const flipOrObserve: fc.Arbitrary<Command> = fc.oneof(
  { weight: 3, arbitrary: flip },
  {
    weight: 1,
    arbitrary: fc.record({ type: fc.constant(`observe` as const), id: ids }),
  },
)
const backendChange: fc.Arbitrary<Command> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      type: fc.constant(`upsert` as const),
      id: ids,
      rank: ranks,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ type: fc.constant(`delete` as const), id: ids }),
  },
)

type RefetchRound = readonly [
  before: Array<Command>,
  changes: Array<Command>,
  after: Array<Command>,
  afterInvalidate: Array<Command> | null,
  hold: {
    command: Extract<Command, { type: `hold` }>
    from: `start` | `refetch`
  } | null,
]
type RefetchCaseRecipe = Omit<Case, `history`> & {
  rounds: Array<RefetchRound>
}

const constructedExhaustionRecipes = new WeakSet<RefetchCaseRecipe>()

export const caseArbitrary: fc.Arbitrary<RefetchCaseRecipe> = fc.record({
  scenario: fc.record({
    encoding: fc.constant(`cursor` as const),
    functionKey: fc.boolean(),
    terms: fc.constantFrom(1 as const, 2 as const),
    orderKey: fc.constantFrom(`rank` as const, `label` as const),
    // Page caps run in named fixed histories only; see the limits above.
    pageCap: fc.constant(undefined),
    limit: fc.integer({ min: 1, max: 3 }),
    offset: fc.integer({ min: 0, max: 1 }),
  }),
  initial: fc.uniqueArray(
    fc.record({ id: ids, rank: ranks, marked: fc.boolean() }),
    { selector: (row) => row.id, minLength: 2, maxLength: 8 },
  ),
  rounds: fc.array(
    fc.tuple(
      fc.array(flip, { maxLength: 3 }),
      fc.array(backendChange, { minLength: 1, maxLength: 4 }),
      fc.array(flipOrObserve, { maxLength: 2 }),
      fc.option<Array<Command>>(
        fc.array(backendChange, { minLength: 1, maxLength: 3 }),
      ),
      fc.option<NonNullable<RefetchRound[4]>>(
        fc.record({
          command: fc.record({
            type: fc.constant(`hold` as const),
            kind: fc.constantFrom(`update` as const, `delete` as const),
            id: ids,
          }),
          from: fc.constantFrom(`start` as const, `refetch` as const),
        }),
        { freq: 3 },
      ),
    ),
    { minLength: 1, maxLength: 3 },
  ),
})

export function resolveRefetchCase(
  recipe: RefetchCaseRecipe,
): Case & { constructedHeldExhaustion?: true } {
  const { scenario, initial, rounds } = recipe
  return {
    scenario,
    initial,
    history: rounds.flatMap(
      ([before, changes, after, afterInvalidate, hold]) => [
        ...(hold?.from === `start` ? [hold.command] : []),
        ...before,
        ...changes,
        ...after,
        // Invalidation and later backend changes are distinct from refetch.
        ...(afterInvalidate
          ? [{ type: `invalidate` as const }, ...afterInvalidate]
          : []),
        ...(hold?.from === `refetch` ? [hold.command] : []),
        { type: `refetch` as const },
        ...(hold ? [{ type: `release` as const }] : []),
      ],
    ),
    ...(constructedExhaustionRecipes.has(recipe)
      ? { constructedHeldExhaustion: true as const }
      : {}),
  }
}

// These are ordinary grammar rounds. Choose two IDs from the generated
// case, preserve its rank and marker choice, and constrain the action order
// so the applied source still holds the last backend row when it is deleted.
export const holdExhaustionBuilders = [1, 2].flatMap((limit) =>
  [false, true].map((functionKey) => ({
    name: `held delete after invalidation, width ${limit}, ${functionKey ? `function` : `static`} Query key`,
    enters: [heldExhaustionState],
    build: (sample: RefetchCaseRecipe): RefetchCaseRecipe => {
      const [first, second] = sample.initial
      const lowId = Math.min(first!.id, second!.id)
      const highId = Math.max(first!.id, second!.id)
      const recipe: RefetchCaseRecipe = {
        scenario: {
          ...sample.scenario,
          functionKey,
          limit,
          offset: 0,
          terms: 1,
          orderKey: `rank`,
        },
        initial: [
          { ...first!, id: lowId },
          { ...first!, id: highId },
        ],
        rounds: [
          [
            [],
            [{ type: `delete`, id: lowId }],
            [],
            [{ type: `delete`, id: highId }],
            {
              command: { type: `hold`, kind: `delete`, id: highId },
              from: `refetch`,
            },
          ],
        ],
      }
      constructedExhaustionRecipes.add(recipe)
      return recipe
    },
  })),
)

// The timing comparison needs only one report reason. Pull both backend
// deletions before the optimistic hold, without an earlier invalidation.
const ordinaryReportApplicationBuilders = holdExhaustionBuilders.map(
  (builder) => ({
    name: builder.name.replace(
      `held delete after invalidation`,
      `first reanswer deletes the held row`,
    ),
    enters: [orderedReportApplicationState],
    build: (base: RefetchCaseRecipe): RefetchCaseRecipe => {
      const recipe = builder.build(base)
      const [before, changes, after, afterInvalidate, hold] = recipe.rounds[0]!
      const oneReport: RefetchCaseRecipe = {
        ...recipe,
        rounds: [
          [before, [...changes, ...afterInvalidate!], after, null, hold],
        ],
      }
      constructedExhaustionRecipes.add(oneReport)
      return oneReport
    },
  }),
)

// Keep the two ordered rows visible until application. The optimistic edit
// only holds the unchanged leading row; the first reanswer deletes its old end.
const reportFaults = new WeakMap<RefetchCaseRecipe, ReportApplicationFault>()
const reportFaultBuilders = (
  ['index comparison', 'change callback'] as const
).flatMap((fault) =>
  [false, true].map((functionKey) => ({
    name: `held first reanswer with ${fault} failure, ${functionKey ? 'function' : 'static'} Query key`,
    enters: [
      orderedReportApplicationState,
      fault === 'index comparison'
        ? rejectedReportApplicationState
        : callbackThrewAfterReportApplicationState,
    ],
    build: (sample: RefetchCaseRecipe): RefetchCaseRecipe => {
      const [first, second] = sample.initial
      const lowId = Math.min(first!.id, second!.id)
      const highId = Math.max(first!.id, second!.id)
      const recipe: RefetchCaseRecipe = {
        scenario: {
          ...sample.scenario,
          functionKey,
          limit: 2,
          offset: 0,
          terms: 1,
          orderKey: 'rank',
        },
        initial: [lowId, highId].map((id) => ({
          id,
          rank: first!.rank,
          marked: true,
        })),
        rounds: [
          [
            [],
            [{ type: 'delete', id: lowId }],
            [],
            null,
            {
              command: { type: 'hold', kind: 'update', id: highId },
              from: 'refetch',
            },
          ],
        ],
      }
      reportFaults.set(recipe, fault)
      return recipe
    },
  })),
)

export const reportApplicationBuilders = [
  ...ordinaryReportApplicationBuilders,
  ...reportFaultBuilders,
]

export function resolveReportApplicationCase(
  recipe: RefetchCaseRecipe,
): OrderedReportApplicationCase {
  const publicationFault = reportFaults.get(recipe)
  if (publicationFault)
    return { ...resolveRefetchCase(recipe), publicationFault }
  if (constructedExhaustionRecipes.has(recipe))
    return resolveRefetchCase(recipe)
  const builder =
    ordinaryReportApplicationBuilders[
      (recipe.scenario.limit % 2) * 2 + Number(recipe.scenario.functionKey)
    ]!
  return resolveRefetchCase(builder.build(recipe))
}

export const heldReportGuardArbitrary: fc.Arbitrary<HeldReportGuardCase> =
  fc.record({
    firstId: fc.integer({ min: 0, max: 3 }),
    firstRank: fc.integer({ min: 0, max: 4 }),
    functionKey: fc.boolean(),
    holdLaterWrite: fc.boolean(),
  })
export const heldReportGuardBuilders = [false, true].map((holdLaterWrite) => ({
  name: holdLaterWrite
    ? 'applied answer with later held source write'
    : 'applied answer with no later held source write',
  enters: [holdLaterWrite ? heldReportGuardState : unheldReportGuardState],
  build: (sample: HeldReportGuardCase): HeldReportGuardCase => ({
    ...sample,
    holdLaterWrite,
  }),
}))

// This exact CI recipe keeps the authored no-op delete as well as the
// operations that the constructed histories need to reach the same law.
export const orderedRefetchFailedHistory: RefetchCaseRecipe = {
  scenario: {
    encoding: 'cursor',
    functionKey: false,
    terms: 1,
    orderKey: 'rank',
    pageCap: undefined,
    limit: 1,
    offset: 0,
  },
  initial: [
    { id: 1, rank: 0, marked: false },
    { id: 2, rank: 0, marked: false },
  ],
  rounds: [
    [
      [],
      [{ type: 'delete', id: 1 }],
      [],
      [
        { type: 'delete', id: 2 },
        { type: 'delete', id: 0 },
      ],
      { command: { type: 'hold', kind: 'delete', id: 2 }, from: 'refetch' },
    ],
  ],
}
