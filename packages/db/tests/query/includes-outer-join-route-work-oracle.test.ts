import { vi } from 'vitest'
import fc from 'fast-check'
import {
  Query,
  createLiveQueryCollection,
  eq,
  toArray,
} from '../../src/query/index.js'
import { BasicIndex } from '../../src/indexes/basic-index.js'
import { withHistoryCleanup } from '../optimistic-history-oracle.js'
import { flushPromises } from '../utils.js'
import { oracleProperty } from '../oracle-config.js'
import { pass, violation } from '../oracle-property.js'
import { createScopedSource } from './includes-scope-identity-oracle.js'
import type { crossJoinParentRoutes } from '../../src/query/compiler/parent-routes.js'

/**
 * # Main-correlated outer joins keep unrelated rows out of parent routes
 *
 * ARCHITECTURE.md law 12 says irrelevant rows must not activate unrelated
 * routes when an applicable index exists. A RIGHT or FULL join whose include
 * correlation is on its main source has no child row when that main source is
 * absent, regardless of the joined source's rows. The plain-row model below
 * therefore pairs each main row with matching anchors inside its one parent;
 * FULL also retains a main row with no anchor.
 * Unrelated joined rows and main-source rows with no selected parent must
 * leave parent-route assembly unchanged. This compares equal public results
 * as irrelevant source rows grow. A joined-correlated RIGHT join has a different
 * premise, because its unmatched joined rows can belong to a selected parent.
 *
 * The driver uses public Query and Collection APIs. A transparent wrapper
 * counts calls to the compiler's route assembler at preload and after each
 * write; public rows are checked at the same cuts. This finite fixture crosses
 * RIGHT/FULL and eager or on-demand direct sources, with two parents, matched
 * and unmatched sides, and applicable indexes. The history changes a main
 * row's join key, removes a matched row, restores it, and moves the key back.
 * It does not measure index traversal, real-provider delivery, or QueryRef
 * routing, which the primary alias oracle checks for row correctness.
 */

const routeWork = vi.hoisted(() => ({ assemblies: 0 }))
vi.mock('../../src/query/compiler/parent-routes.js', async (importOriginal) => {
  const original = await importOriginal<{
    crossJoinParentRoutes: typeof crossJoinParentRoutes
  }>()
  return {
    ...original,
    crossJoinParentRoutes: (
      ...args: Parameters<typeof original.crossJoinParentRoutes>
    ) => {
      const [input, parentKeyStream, assemble] = args
      return original.crossJoinParentRoutes(
        input,
        parentKeyStream,
        (...values) => {
          routeWork.assemblies++
          return assemble(...values)
        },
      )
    },
  }
})

type Parent = { id: number }
type Main = { id: number; parentId: number; anchorId: number }
type Anchor = { id: number }
type Kind = `right` | `full`
type Mode = `eager` | `onDemand`
type RouteWorkHistory = {
  kind: Kind
  mode: Mode
  extraSource: `main` | `anchor`
  extraCount: number
}
type Expected = {
  parentId: number
  mainId: number | undefined
  anchorId: number | undefined
}

const sortRows = (rows: Array<Expected>) =>
  rows.sort(
    (a, b) =>
      a.parentId - b.parentId ||
      (a.mainId ?? Infinity) - (b.mainId ?? Infinity) ||
      (a.anchorId ?? Infinity) - (b.anchorId ?? Infinity),
  )

const expectedRows = (
  parents: ReadonlyArray<Parent>,
  mains: ReadonlyArray<Main>,
  anchors: ReadonlyArray<Anchor>,
  kind: Kind,
): Array<Expected> =>
  sortRows(
    parents.flatMap((parent) =>
      mains
        .filter((main) => main.parentId === parent.id)
        .flatMap((main): Array<Expected> => {
          const matches = anchors.filter(
            (anchor) => anchor.id === main.anchorId,
          )
          if (matches.length === 0 && kind === `full`) {
            return [
              {
                parentId: parent.id,
                mainId: main.id,
                anchorId: undefined,
              },
            ]
          }
          return matches.map((anchor) => ({
            parentId: parent.id,
            mainId: main.id,
            anchorId: anchor.id,
          }))
        }),
    ),
  )

const parentRows: Array<Parent> = [{ id: 1 }, { id: 2 }]
const mainRows: Array<Main> = [
  { id: 10, parentId: 1, anchorId: 7 },
  { id: 11, parentId: 1, anchorId: 99 },
]
const anchorRows: Array<Anchor> = [{ id: 7 }]
const histories = [
  { cut: `main key moves into match`, row: { ...mainRows[1]!, anchorId: 7 } },
  { cut: `matched main row disappears`, row: 10 },
  { cut: `matched main row returns`, row: mainRows[0]! },
  { cut: `main key moves out of match`, row: mainRows[1]! },
]

// Plain snapshot recomputation uses only mains belonging to a selected parent
// and the matching anchors. Extra rows have no bearing on the reference result.
function model({ kind }: RouteWorkHistory) {
  const mains = new Map(mainRows.map((row) => [row.id, row]))
  const rows = [expectedRows(parentRows, mainRows, anchorRows, kind)]
  for (const { row } of histories) {
    if (typeof row === `number`) mains.delete(row)
    else mains.set(row.id, row)
    rows.push(expectedRows(parentRows, [...mains.values()], anchorRows, kind))
  }
  return rows
}

async function driveRouteWork(
  history: RouteWorkHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const { kind, mode, extraSource, extraCount } = history
  const extraIds = Array.from({ length: extraCount }, (_, index) => 100 + index)
  const run = async (size: `baseline` | `scaled`) => {
    const mainsInput =
      size === `scaled` && extraSource === `main`
        ? [
            ...mainRows,
            ...extraIds.map((id) => ({ id, parentId: id, anchorId: 7 })),
          ]
        : mainRows
    const anchorsInput =
      size === `scaled` && extraSource === `anchor`
        ? [...anchorRows, ...extraIds.map((id) => ({ id }))]
        : anchorRows
    const parents = createScopedSource(
      `route-work-parent-${kind}-${mode}-${size}`,
      parentRows,
      `eager`,
    )
    const mains = createScopedSource(
      `route-work-main-${kind}-${mode}-${size}`,
      mainsInput,
      mode,
    )
    const anchors = createScopedSource(
      `route-work-anchor-${kind}-${mode}-${size}`,
      anchorsInput,
      mode,
    )
    mains.collection.createIndex((row) => row.parentId, {
      indexType: BasicIndex,
    })
    mains.collection.createIndex((row) => row.anchorId, {
      indexType: BasicIndex,
    })
    anchors.collection.createIndex((row) => row.id, {
      indexType: BasicIndex,
    })
    const live = createLiveQueryCollection({
      query: new Query()
        .from({ parent: parents.collection })
        .select(({ parent }) => ({
          id: parent.id,
          rows: toArray(
            new Query()
              .from({ main: mains.collection })
              .join(
                { anchor: anchors.collection },
                ({ main, anchor }) => eq(main.anchorId, anchor.id),
                kind,
              )
              .where(({ main }) => eq(main.parentId, parent.id))
              .select(({ main, anchor }) => ({
                mainId: main.id,
                anchorId: anchor.id,
              })),
          ),
        })),
    })

    return withHistoryCleanup(
      async () => {
        const record = (cut: string) => {
          observe(`${size}: ${cut}`, {
            rows: sortRows(
              live.toArray.flatMap(({ id, rows: children }) =>
                children.map(({ mainId, anchorId }) => ({
                  parentId: id,
                  mainId,
                  anchorId,
                })),
              ),
            ),
            assemblies: routeWork.assemblies,
          })
        }
        routeWork.assemblies = 0
        await live.preload()
        record(`preload`)
        if (
          size === `scaled` &&
          (mode === `onDemand` ||
            extraIds.every((id) =>
              (extraSource === `main` ? mains : anchors).collection.has(id),
            ))
        ) {
          observe(`reach`, routeWorkState(history))
        }
        for (const { cut, row } of histories) {
          routeWork.assemblies = 0
          if (typeof row === `number`) mains.remove(row)
          else mains.put(row)
          await flushPromises()
          record(cut)
        }
      },
      () => [
        () => live.cleanup(),
        () => parents.collection.cleanup(),
        () => mains.collection.cleanup(),
        () => anchors.collection.cleanup(),
      ],
    )
  }

  await run(`baseline`)
  await run(`scaled`)
}

const routeWorkLaw = `A RIGHT or FULL join correlated on its main source publishes the plain-row join and keeps unrelated source rows out of its parent routes.`
const routeWorkState = ({
  kind,
  mode,
  extraSource,
}: Omit<RouteWorkHistory, 'extraCount'>) => `${kind}/${mode}/${extraSource}`
const routeWorkCells = ([`right`, `full`] as const).flatMap((kind) => [
  { kind, mode: `eager`, extraSource: `main` } as const,
  { kind, mode: `eager`, extraSource: `anchor` } as const,
  { kind, mode: `onDemand`, extraSource: `anchor` } as const,
])
type RouteCut = { rows: Array<Expected>; assemblies: number }

oracleProperty({
  id: `includes-outer-join-route-work.main-correlation`,
  law: {
    statement: routeWorkLaw,
    authority: `Live-query ARCHITECTURE.md, law 12 (work), and the main-correlated RIGHT and FULL conditions at the start of this oracle.`,
    limits: `Two controlled parent routes, direct indexed sources, and two to four additional unrelated rows. The main-source growth histories use eager Collections so irrelevant main rows reach the query. Joined-source growth retains eager and on-demand histories. Checks public rows and growth of route assembly at preload and after four main-source writes, without a traversal count or real-provider claim.`,
  },
  owns: [
    `src/collection/change-events.ts#createFilterFunctionFromExpression`,
    `src/collection/index.ts#createCollection`,
    `src/indexes/basic-index.ts`,
    `src/query/compiler/index.ts#processFromClause`,
    `src/query/live-query-collection.ts#createLiveQueryCollection`,
  ],
  histories: {
    arbitrary: fc.oneof(
      fc.record({
        kind: fc.constantFrom(`right`, `full`),
        mode: fc.constant(`eager`),
        extraSource: fc.constant(`main`),
        extraCount: fc.integer({ min: 2, max: 4 }),
      }),
      fc.record({
        kind: fc.constantFrom(`right`, `full`),
        mode: fc.constantFrom(`eager`, `onDemand`),
        extraSource: fc.constant(`anchor`),
        extraCount: fc.integer({ min: 2, max: 4 }),
      }),
    ),
    runs: 8,
    fixedSeeds: [2326],
    states: routeWorkCells.map(routeWorkState),
    constructed: routeWorkCells.map((cell) => ({
      name: routeWorkState(cell),
      enters: [routeWorkState(cell)],
      build: (history: RouteWorkHistory) => ({ ...history, ...cell }),
    })),
  },
  resolve: (history) => history,
  model,
  driver: driveRouteWork,
  check(history, trace, expected) {
    const state = routeWorkState(history)
    if (
      !trace.some(
        ({ checkpoint, value }) => checkpoint === `reach` && value === state,
      )
    ) {
      return violation(
        `scaled source`,
        `The expanded source history did not reach its observed cut.`,
        routeWorkLaw,
      )
    }
    const cuts = [`preload`, ...histories.map(({ cut }) => cut)]
    for (const [index, cut] of cuts.entries()) {
      const baseline = trace.find(
        ({ checkpoint }) => checkpoint === `baseline: ${cut}`,
      )?.value as RouteCut | undefined
      const scaled = trace.find(
        ({ checkpoint }) => checkpoint === `scaled: ${cut}`,
      )?.value as RouteCut | undefined
      const rows = JSON.stringify(expected[index])
      if (
        JSON.stringify(baseline?.rows) !== rows ||
        JSON.stringify(scaled?.rows) !== rows
      ) {
        return violation(
          cut,
          `The public rows differ from the plain-row join.`,
          routeWorkLaw,
          {
            actual: { baseline: baseline?.rows, scaled: scaled?.rows },
            expected: expected[index],
          },
        )
      }
      if (baseline?.assemblies !== scaled?.assemblies) {
        return violation(
          cut,
          `Unrelated source rows changed the number of assembled parent routes.`,
          routeWorkLaw,
          {
            actual: scaled?.assemblies,
            expected: baseline?.assemblies,
          },
        )
      }
    }
    return pass
  },
  calibrations: routeWorkCells.map(routeWorkState).map((state) => ({
    name: `rejects missing ${state} reach`,
    law: routeWorkLaw,
    history: { constructed: state },
    corrupt: (trace) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})
