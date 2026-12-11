import { fc } from '@fast-check/vitest'
import { describe, expect } from 'vitest'
import { expectRowSnapshot } from '../conformance/row-snapshot-oracle.js'
import {
  expectedPublicField,
  expectedSelectedPublicField,
  fieldStages,
  publicFieldSymbol,
  runPublicFieldOverlapCell,
} from '../conformance/public-field-oracle.js'
import { createCollection } from '../../src/collection/index.js'
import { localOnlyCollectionOptions } from '../../src/local-only.js'
import { mockSyncCollectionOptions, withOracleCleanup } from '../utils.js'
import {
  Query,
  add,
  and,
  coalesce,
  count,
  createLiveQueryCollection,
  eq,
  groupKeys,
  gt,
  lt,
  lte,
  materialize,
  multiply,
  sum,
  toArray,
} from '../../src/query/index.js'
import { oracleProperty, pass, violation } from '../oracle-config.js'
import { evaluateReferenceExpression } from '../reference-expression-oracle.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
  rejectAt,
} from '../oracle-assertion-adapter.js'
import { requiredIncludesObservations } from './includes-state-observations.js'
import {
  checkMaterializedInputRows,
  checkOuterJoinKeyRows,
  expectedMaterializedInputRows,
  expectedOuterJoinKeyRows,
  grammarCellName,
  grammarCells,
  materializedInputCells,
  materializedInputGrammar,
  outerJoinKeyGrammar,
} from './includes-context-transport-model-oracle.js'
import { createControlledCollection } from './includes-oracle-helpers.js'
import {
  createGrammarCollection,
  expectEveryForm,
  expectNoPrivateSymbolsDeep,
  ids,
  includeInEveryForm,
  materializationForms,
  readEveryForm,
  runWithCleanup,
} from './includes-context-transport-helpers.js'
import type {
  AggregationCell,
  CorrelationDomainCell,
  DerivedResultCell,
  GrammarCell,
  JoinCell,
  LexicalScopeCell,
  MaterializedInputCell,
  MaterializedInputChild,
  MaterializedInputGrandchild,
  MaterializedInputRow,
  NamespaceCollisionCell,
  OuterKeyRow,
  ParentProjectionCell,
  PublicSurfaceCell,
  RecursiveSourceCell,
  UnionIdentityCell,
  routeContextGrammar,
} from './includes-context-transport-model-oracle.js'
import type {
  PublicFieldCell,
  PublicFieldOverlapCell,
  PublicFieldOverlapHost,
  PublicFieldOverlapRow,
  PublicFieldRow,
} from '../conformance/public-field-oracle.js'
import type { Observation } from '../oracle-config.js'
import type { RefLeaf } from '../../src/query/builder/types.js'
import type { InitialQueryBuilder } from '../../src/query/builder/index.js'
import type { Collection } from '../../src/collection/index.js'
import type { ControlledCollection } from './includes-oracle-helpers.js'
import type {
  MaterializationForm,
  MaterializedForms,
} from './includes-context-transport-helpers.js'

/**
 * A bound source named `$selected` keeps its lexical meaning. The unbound
 * `$selected` supplied after SELECT instead reads that query's projected row
 * (live-queries.md, Ordering by SELECT Fields). Law 1 permits the source name;
 * neither spelling nor projection may replace its captured binding.
 *
 * This grammar crosses local ordering, direct/QueryRef/nested ancestor
 * dependencies, and unbound result ordering with shallow/deep captures.
 * Two parents share the same child group
 * but require opposite orders. The independent model sorts numeric source
 * facts, before and after a parent update and a child update. The three public
 * materializations receive the same ancestor query. Provider scheduling,
 * grouping, and arbitrary recursive depths remain outside this property.
 */
const selectedBindingPlacements = [
  `own order`,
  `ancestor order`,
  `ancestor query-ref order`,
  `ancestor nested include`,
  `ancestor joined query-ref`,
  `selected order`,
] as const
type SelectedBindingHistory = {
  alias: `parent` | `$selected`
  placement: (typeof selectedBindingPlacements)[number]
  deep: boolean
  first: number
  rank: number
  gap: number
  width: number
}
const selectedBindingState = ({
  alias,
  placement,
  deep,
}: Pick<SelectedBindingHistory, `alias` | `placement` | `deep`>) =>
  `${alias}, ${placement}, ${deep ? `deep` : `field`}`
const selectedBindingCells = ([`parent`, `$selected`] as const).flatMap(
  (alias) =>
    selectedBindingPlacements.flatMap((placement) =>
      [false, true].map((deep) => ({ alias, placement, deep })),
    ),
)
const requiredSelectedBinding = new WeakMap<SelectedBindingHistory, string>()
const selectedBindingLaw = `Captured source references retain their lexical binding when the source is named $selected, while unbound $selected reads the query's projected result.`

oracleProperty({
  id: `includes-context-transport.selected-source-binding`,
  law: {
    statement: selectedBindingLaw,
    authority: `Live-query ARCHITECTURE.md, Identity and normative law 1; docs/guides/live-queries.md, Ordering by SELECT Fields.`,
    limits: `Two eager parents and two to four shared eager children. Structured local references, direct and QueryRef ancestor captures, and a nested include that correlates only to its grandparent. Shallow/deep numeric paths and the unbound selected namespace; public ordered rows at preload and two applied source updates.`,
  },
  owns: [
    `src/query/compiler/index.ts#compileQueryInternal`,
    `src/query/compiler/evaluators.ts#compileRef`,
    `src/query/builder/index.ts#collectExternalRefsFromQuery`,
  ],
  histories: {
    arbitrary: fc.record({
      alias: fc.constantFrom(`parent` as const, `$selected` as const),
      placement: fc.constantFrom(...selectedBindingPlacements),
      deep: fc.boolean(),
      first: fc.integer({ min: 1, max: 100 }),
      rank: fc.integer({ min: -20, max: 20 }),
      gap: fc.integer({ min: 1, max: 10 }),
      width: fc.integer({ min: 2, max: 4 }),
    }),
    runs: 12,
    fixedSeeds: [2326],
    fixed: (
      [`own order`, `ancestor order`, `ancestor query-ref order`] as const
    ).map((placement) => ({
      name: `captured $selected source in ${placement}`,
      history: {
        alias: `$selected` as const,
        placement,
        deep: placement !== `own order`,
        first: 1,
        rank: 0,
        gap: 1,
        width: 2,
      },
    })),
    states: selectedBindingCells.map(selectedBindingState),
    constructed: selectedBindingCells.flatMap((cell) =>
      Array.from({ length: 5 }, (_, index) => ({
        name: `${selectedBindingState(cell)}/${index}`,
        enters: [selectedBindingState(cell)],
        build(sample: SelectedBindingHistory) {
          const history = { ...sample, ...cell }
          requiredSelectedBinding.set(history, selectedBindingState(cell))
          return history
        },
      })),
    ),
  },
  resolve: (history) => ({
    ...history,
    requiredState: requiredSelectedBinding.get(history),
  }),
  model({ first, rank, gap, width, placement }) {
    // Source role, rather than alias text or compiler route metadata, decides
    // each result. Changing the first parent's rank reverses the local order.
    const rows = (updatedParent: boolean, updatedChild: boolean) => {
      const parents = [0, 1].map((position) => ({
        id: first + position,
        rank: rank + (position === 0 && updatedParent ? 2 : position) * gap,
        direction: position === 0 && !updatedParent ? -1 : 1,
      }))
      if (!placement.startsWith(`ancestor`))
        return parents
          .sort((left, right) =>
            placement === `selected order`
              ? left.rank - right.rank
              : right.rank - left.rank,
          )
          .map(({ id }) => ({ id }))
      return parents.map(({ id, direction }) => {
        const ordered = Array.from({ length: width }, (_, position) => ({
          id: first * 10 + position,
          rank:
            rank +
            (position === 0 && updatedChild ? width + 1 : position) * gap,
        })).sort((left, right) => direction * (left.rank - right.rank))
        const children = ordered.map((child) => ({
          id: child.id,
          direction,
          ...(placement === `ancestor nested include` ||
          placement === `ancestor joined query-ref`
            ? {
                grandchildren: ordered.map((grandchild) => ({
                  id: grandchild.id,
                  direction,
                })),
              }
            : {}),
        }))
        return {
          id,
          ...Object.fromEntries(
            materializationForms.map((form) => [form, children]),
          ),
        }
      })
    }
    return {
      preload: rows(false, false),
      parent: rows(true, false),
      child: rows(true, true),
    }
  },
  async driver(history, observe) {
    const { alias, placement, deep, first, rank, gap, width } = history
    const parents = createGrammarCollection(
      `selected-binding-parents`,
      [0, 1].map((position) => ({
        id: first + position,
        group: 1,
        rank: rank + position * gap,
        direction: position === 0 ? -1 : 1,
        detail: {
          order: {
            rank: rank + position * gap,
            direction: position === 0 ? -1 : 1,
          },
        },
      })),
    )
    const children = createGrammarCollection(
      `selected-binding-children`,
      Array.from({ length: width }, (_, position) => ({
        id: first * 10 + position,
        group: 1,
        rank: rank + position * gap,
      })),
    )
    const construct = () =>
      createLiveQueryCollection((q) => {
        let captured!: RefLeaf<number>
        let capturedId!: RefLeaf<number>
        const selected = q
          .from({ [alias]: parents.collection })
          .select((sources) => {
            const parent = sources[alias]!
            capturedId = parent.id
            captured = deep ? parent.detail.order.rank : parent.rank
            if (!placement.startsWith(`ancestor`))
              return { id: parent.id, marker: multiply(captured, -1) }
            const direction = deep
              ? parent.detail.order.direction
              : parent.direction
            if (placement === `ancestor joined query-ref`) {
              const inner = q
                .from({ entry: children.collection })
                .where(({ entry }) => eq(entry.group, parent.group))
                .select(({ entry }) => ({
                  id: entry.id,
                  group: entry.group,
                  rank: entry.rank,
                  direction,
                  grandchildren: toArray(
                    q
                      .from({ grandchild: children.collection })
                      .where(({ grandchild }) =>
                        eq(grandchild.group, parent.group),
                      )
                      .select(({ grandchild }) => ({
                        id: grandchild.id,
                        direction,
                      }))
                      .orderBy(({ grandchild }) =>
                        multiply(grandchild.rank, direction),
                      ),
                  ),
                }))
              const joined = q
                .from({ anchor: children.collection })
                .innerJoin({ [alias]: inner }, (refs) =>
                  eq(
                    add(refs.anchor!.rank, direction),
                    add(refs[alias]!.rank, direction),
                  ),
                )
                .where(({ anchor }) => eq(anchor!.group, parent.group))
                .select((refs) => ({
                  id: refs[alias]!.id,
                  direction: refs[alias]!.direction,
                  grandchildren: refs[alias]!.grandchildren,
                }))
                .orderBy(({ anchor }) => multiply(anchor!.rank, direction))
              return { id: parent.id, ...includeInEveryForm(joined) }
            }
            if (placement === `ancestor nested include`) {
              const nested = q
                .from({ child: children.collection })
                .where(({ child }) => eq(child.group, parent.group))
                .select(({ child }) => ({
                  id: child.id,
                  direction,
                  grandchildren: toArray(
                    q
                      .from({ grandchild: children.collection })
                      .where(({ grandchild }) =>
                        eq(grandchild.group, parent.group),
                      )
                      .select(({ grandchild }) => ({
                        id: grandchild.id,
                        direction,
                      }))
                      .orderBy(({ grandchild }) =>
                        multiply(grandchild.rank, direction),
                      ),
                  ),
                }))
                .orderBy(({ child }) => multiply(child.rank, direction))
              return { id: parent.id, ...includeInEveryForm(nested) }
            }
            if (placement === `ancestor query-ref order`) {
              // Only the recursive source reads the ancestor's direction.
              // The outer include names just the correlation group, so it
              // cannot accidentally supply the missing dependency itself.
              const inner = q
                .from({ child: children.collection })
                .select(({ child }) => ({
                  id: child.id,
                  group: child.group,
                  rank: child.rank,
                  direction,
                }))
                .orderBy(({ child }) => multiply(child.rank, direction))
              const outer = q
                .from({ nested: inner })
                .where(({ nested }) => eq(nested.group, parent.group))
                .select(({ nested }) => ({
                  id: nested.id,
                  direction: nested.direction,
                }))
                .orderBy(({ nested }) =>
                  multiply(nested.rank, nested.direction),
                )
              return { id: parent.id, ...includeInEveryForm(outer) }
            }
            return {
              id: parent.id,
              ...includeInEveryForm(
                q
                  .from({ child: children.collection })
                  .where(({ child }) => eq(child.group, parent.group))
                  .select(({ child }) => ({ id: child.id, direction }))
                  .orderBy(({ child }) => multiply(child.rank, direction)),
              ),
            }
          })
        return placement.startsWith(`ancestor`)
          ? selected.orderBy(() => capturedId)
          : placement === `selected order`
            ? selected.orderBy(({ $selected }) => $selected.marker, `desc`)
            : selected.orderBy(() => captured, `desc`)
      })
    let live: ReturnType<typeof construct> | undefined
    await withOracleCleanup(async () => {
      try {
        live = construct()
        await live.preload()
      } catch (error) {
        observe(
          `query failure`,
          error instanceof Error ? error.message : String(error),
        )
        return
      }
      const read = () =>
        live!.toArray.map((row) => {
          if (!placement.startsWith(`ancestor`)) return { id: row.id }
          const forms = row as unknown as { id: number } & MaterializedForms<{
            id: number
            direction: number
            grandchildren?: Array<{ id: number; direction: number }>
          }>
          return {
            id: forms.id,
            ...readEveryForm(forms, (values) =>
              [...values].map(({ id, direction, grandchildren }) => ({
                id,
                direction,
                ...(placement === `ancestor nested include` ||
                placement === `ancestor joined query-ref`
                  ? {
                      grandchildren: grandchildren?.map((grandchild) => ({
                        id: grandchild.id,
                        direction: grandchild.direction,
                      })),
                    }
                  : {}),
              })),
            ),
          }
        })
      observe(`preload`, read())
      parents.write(`update`, {
        id: first,
        group: 1,
        rank: rank + 2 * gap,
        direction: 1,
        detail: { order: { rank: rank + 2 * gap, direction: 1 } },
      })
      observe(`parent`, read())
      children.write(`update`, {
        id: first * 10,
        group: 1,
        rank: rank + (width + 1) * gap,
      })
      observe(`child`, read())
      if (
        parents.collection.get(first)?.direction === 1 &&
        children.collection.has(first * 10)
      )
        observe(`reach`, selectedBindingState(history))
    }, [
      async () => {
        await live?.cleanup()
      },
      () => children.collection.cleanup(),
      () => parents.collection.cleanup(),
    ])
  },
  check(history, trace, expected) {
    const failure = trace.find(
      ({ checkpoint }) => checkpoint === `query failure`,
    )
    if (failure)
      return violation(
        `query failure`,
        `A legal bound source failed to materialize.`,
        selectedBindingLaw,
        { actual: failure.value, expected: `successful materialization` },
      )
    for (const [checkpoint, wanted] of [
      ...Object.entries(expected),
      [`reach`, history.requiredState ?? selectedBindingState(history)],
    ] as const) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(wanted))
        return violation(
          checkpoint,
          `Source binding and result namespace disagree.`,
          selectedBindingLaw,
          { actual, expected: wanted },
        )
    }
    return pass
  },
  calibrations: selectedBindingCells.flatMap((cell) =>
    Array.from({ length: 5 }, (_, index) => ({
      name: `${selectedBindingState(cell)}/${index} rejects missing constructed reach`,
      law: selectedBindingLaw,
      history: { constructed: `${selectedBindingState(cell)}/${index}` },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
  ),
})

/**
 * # How can a parent value cross a nested query without becoming user data?
 *
 * Contract authority: `packages/db/src/query/live/ARCHITECTURE.md`, especially
 * Route-context transport and normative route, nested-propagation, and
 * publication laws.
 *
 * A correlated include needs values from its lexical parent. The compiler
 * carries that route context through filters, projections, joins, aggregates,
 * unions, query references, and windows. The context is internal compiler
 * metadata. User callbacks and query results must never see it.
 *
 * This oracle states five laws:
 *
 * 1. Every supported query boundary preserves the parent correlation.
 * 2. Different parents keep different routes, even when they share child rows.
 * 3. Collection, `toArray`, and `materialize` produce the same public values.
 * 4. Parent and child updates recompute only from the current public sources.
 * 5. Private route metadata never leaks through rows, callbacks, symbols,
 *    opaque objects, cycles, or adversarial property names.
 *
 * One reference compiler would repeat the production compiler and risk the
 * same bugs. This file instead declares a grammar of transport boundaries.
 * Each grammar family has a small JavaScript model for its own result. The
 * production side compiles the matching live query and crosses the full
 * boundary. The suite expands the grammar across three materialization forms
 * and three checkpoints for 819 explicit observations. The public-field family
 * adds 1200 observations across five admission stages and four receiving paths.
 * This finite matrix does
 * not establish arbitrary query structures, values, or update histories.
 *
 * This suite owns route-context transport and public-data hygiene. The temporal
 * oracle owns demand lifetime. The publication oracle owns coherent callbacks.
 * The Collection oracle owns facade identity and retirement.
 *
 * The fixed path witnesses, which check dotted and nested parent fields and
 * distinct include result paths, are unit tests in
 * `includes-context-transport.test.ts`. They model a property path as its
 * sequence of segments: a parent field named `a.b` and a nested field `a.b`
 * are distinct values, as are a dotted ancestor alias and two ordinary path
 * segments. These fixed fixtures do not claim arbitrary path segments or
 * materialization forms beyond the displayed `toArray` queries.
 */

// The route-context grammar (checkpoints, routeContextGrammar, grammarCells,
// and grammarCellName) lives in includes-context-transport-model-oracle.ts.

// Law: a child row carries each parent snapshot in the form its projection
// selected, read from the current parent row, so a parent update changes every
// form.
function expectedParentSnapshots(
  parents: ControlledCollection<{ id: number; group: number; token: string }>,
  children: ControlledCollection<{ id: number; parentGroup: number }>,
  shape: (typeof routeContextGrammar.parentProjection.shapes)[number],
  parentId: number,
) {
  const parent = parents.collection.get(parentId)!
  return children.collection.toArray
    .filter((child) => child.parentGroup === parent.group)
    .map(({ id }) => ({
      id,
      parentSnapshot:
        shape === `field` ? { token: parent.token } : { ...parent },
    }))
}

async function runParentProjectionCell({
  shape,
}: ParentProjectionCell): Promise<void> {
  type ParentRow = { id: number; group: number; token: string }
  const parentRows: Array<ParentRow> = [
    { id: 1, group: 1, token: `one` },
    { id: 2, group: 1, token: `two` },
  ]
  const parents = createGrammarCollection(
    `projection-${shape}-parents`,
    parentRows,
  )
  const children = createGrammarCollection(`projection-${shape}-children`, [
    { id: 10, parentGroup: 1 },
    { id: 20, parentGroup: 1 },
  ])
  const live = createLiveQueryCollection((q) =>
    q
      .from({ parent: parents.collection })
      .orderBy(({ parent }) => parent.id)
      .select(({ parent }) => {
        const correlated = q
          .from({ child: children.collection })
          .where(({ child }) => eq(child.parentGroup, parent.group))
        const rows = correlated
          .orderBy(({ child }) => child.id)
          .select(({ child }) => ({
            id: child.id,
            parentSnapshot:
              shape === `field`
                ? { token: parent.token }
                : coalesce(parent, null),
          }))
        return { id: parent.id, ...includeInEveryForm(rows) }
      }),
  )

  const project = (rows: Iterable<{ id: number; parentSnapshot: unknown }>) =>
    [...rows].map(({ id, parentSnapshot }) => ({ id, parentSnapshot }))
  const assertParents = () => {
    for (const parent of parents.collection.toArray) {
      expectEveryForm(
        live.get(parent.id)!,
        project,
        expectedParentSnapshots(parents, children, shape, parent.id),
      )
    }
  }

  await runWithCleanup(live, [parents, children], async () => {
    await live.preload()
    assertParents()

    const updatedParent = { id: 1, group: 1, token: `updated` }
    parents.write(`update`, updatedParent)
    assertParents()

    children.write(`insert`, { id: 30, parentGroup: 1 })
    assertParents()
  })
}

// Law: a child correlates with a parent only when both correlation values are
// equal and non-null; a null, undefined or absent value on either side matches
// no child.
function expectedCorrelatedIds(
  parents: ControlledCollection<{ id: number; group?: number | null }>,
  children: ControlledCollection<{ id: number; parentGroup: number | null }>,
  parentId = 1,
) {
  const parentGroup = parents.collection.get(parentId)!.group
  return children.collection.toArray
    .filter(
      (child) =>
        parentGroup != null &&
        child.parentGroup != null &&
        child.parentGroup === parentGroup,
    )
    .map(({ id }) => id)
}

async function runCorrelationDomainCell({
  state,
  boundary,
}: CorrelationDomainCell): Promise<void> {
  type ParentRow = { id: number; group?: number | null }
  type ChildRow = { id: number; parentGroup: number | null }
  const name = `correlation-${boundary}-${state}`
  const parentInState = (): ParentRow =>
    state === `absent`
      ? { id: 1 }
      : {
          id: 1,
          group:
            state === `null` ? null : state === `undefined` ? undefined : 999,
        }
  // The matched sibling admits a child row while parent 1's route is in the
  // selected state, so a recursive source crosses that row with both routes.
  const parents = createGrammarCollection<ParentRow>(`${name}-parents`, [
    parentInState(),
    { id: 2, group: 1 },
  ])
  const children = createGrammarCollection<ChildRow>(`${name}-children`, [
    { id: 10, parentGroup: null },
    { id: 20, parentGroup: 1 },
  ])
  const live = createLiveQueryCollection((q) =>
    q.from({ parent: parents.collection }).select(({ parent }) => {
      const direct = () =>
        q
          .from({ child: children.collection })
          .where(({ child }) => eq(child.parentGroup, parent.group))
          .orderBy(({ child }) => child.id)
          .select(({ child }) => ({ id: child.id }))
      // The QueryRef exposes every child; the enclosing correlation filter
      // selects the parent's group after the source boundary.
      const queryRef = () =>
        q
          .from({
            ref: q.from({ child: children.collection }).select(({ child }) => ({
              id: child.id,
              parentGroup: child.parentGroup,
            })),
          })
          .where(({ ref }) => eq(ref.parentGroup, parent.group))
          .orderBy(({ ref }) => ref.id)
          .select(({ ref }) => ({ id: ref.id }))
      // One grouped row per child group, identified by that group's value.
      const groupedQueryRef = () =>
        q
          .from({
            grouped: q
              .from({ child: children.collection })
              .groupBy(({ child }) => child.parentGroup)
              .select(({ child }) => ({
                parentGroup: child.parentGroup,
                count: count(child.id),
              })),
          })
          .where(({ grouped }) => eq(grouped.parentGroup, parent.group))
          .select(({ grouped }) => ({ id: grouped.parentGroup }))
      // Each boundary builds a differently typed query, so each is included
      // on its own branch.
      const included =
        boundary === `direct`
          ? includeInEveryForm(direct())
          : boundary === `query-ref`
            ? includeInEveryForm(queryRef())
            : includeInEveryForm(groupedQueryRef())
      return { id: parent.id, ...included }
    }),
  )

  // A grouped source has one row per child group, named by its group value.
  const expected = (parentId: number) => {
    const childIds = expectedCorrelatedIds(parents, children, parentId)
    if (boundary !== `grouped-query-ref`) return childIds
    return childIds.length > 0 ? [parents.collection.get(parentId)!.group] : []
  }
  const assertResult = () => {
    for (const parentId of [1, 2])
      expectEveryForm(
        // A grouped row's id is its group value, which the correlation
        // filter keeps non-null, so every boundary yields numeric ids.
        live.get(parentId)! as unknown as MaterializedForms<{ id: number }>,
        ids,
        expected(parentId),
      )
  }

  await runWithCleanup(live, [parents, children], async () => {
    await live.preload()
    assertResult()

    parents.write(`update`, { id: 1, group: 1 })
    assertResult()

    children.write(`insert`, { id: 30, parentGroup: 1 })
    assertResult()

    // Returning to the selected state retires parent 1's matched route while
    // the sibling keeps its own.
    parents.write(`update`, parentInState())
    assertResult()
  })
}

// Law: an immediate parent includes the children of its group whose value is
// below that parent threshold, in ascending id order.
function expectedThresholdChildIds(
  parents: ControlledCollection<{
    id: number
    group: number
    threshold: number
  }>,
  children: ControlledCollection<{
    id: number
    parentGroup: number
    group: number
    value: number
  }>,
  parentId: number,
) {
  const parent = parents.collection.get(parentId)!
  return children.collection.toArray
    .filter(
      (child) =>
        child.parentGroup === parent.group && child.value < parent.threshold,
    )
    .map(({ id }) => id)
    .sort((left, right) => left - right)
}

// Law: a lexical ancestor's threshold filters the grandchildren whose parent
// group equals the given child group.
function expectedGrandchildIds(
  parents: ControlledCollection<{
    id: number
    group: number
    threshold: number
  }>,
  grandchildren: ControlledCollection<{
    id: number
    parentGroup: number
    value: number
  }>,
  parentId: number,
  childGroup: number,
) {
  const parent = parents.collection.get(parentId)!
  return grandchildren.collection.toArray
    .filter(
      (grandchild) =>
        grandchild.parentGroup === childGroup &&
        grandchild.value < parent.threshold,
    )
    .map(({ id }) => id)
    .sort((left, right) => left - right)
}

// Law: each child of the parent carries the grandchild ids of its group,
// computed by the grandchild model, in every public form.
function expectedNestedRows(
  parents: ControlledCollection<{
    id: number
    group: number
    threshold: number
  }>,
  children: ControlledCollection<{
    id: number
    parentGroup: number
    group: number
    value: number
  }>,
  grandchildren: ControlledCollection<{
    id: number
    parentGroup: number
    value: number
  }>,
  parentId: number,
) {
  return children.collection.toArray
    .filter(
      (child) => child.parentGroup === parents.collection.get(parentId)!.group,
    )
    .map((child) => ({
      id: child.id,
      grandchildren: Object.fromEntries(
        materializationForms.map((form) => [
          form,
          expectedGrandchildIds(parents, grandchildren, parentId, child.group),
        ]),
      ),
    }))
}

// Both lexical histories are legal structured plans. Admission and preload
// must succeed before their relational values can be compared. Judge only
// these public calls here; setup and cleanup errors remain driver failures.
function admitLexicalQuery<T>(construct: () => T): T {
  let live!: T
  oracleAssertion(`lexical route admission`, () =>
    expect(() => {
      live = construct()
    }).not.toThrow(),
  )
  return live
}

async function runLexicalScopeCell({ scope }: LexicalScopeCell): Promise<void> {
  const parents = createGrammarCollection(`scope-${scope}-parents`, [
    { id: 1, group: 1, threshold: 2 },
    { id: 2, group: 1, threshold: 4 },
  ])
  const children = createGrammarCollection(`scope-${scope}-children`, [
    { id: 10, parentGroup: 1, group: 10, value: 1 },
    { id: 20, parentGroup: 1, group: 20, value: 3 },
  ])
  const grandchildren = createGrammarCollection(
    `scope-${scope}-grandchildren`,
    [
      { id: 100, parentGroup: 10, value: 1 },
      { id: 200, parentGroup: 10, value: 3 },
    ],
  )

  if (scope === `immediate-parent`) {
    const live = admitLexicalQuery(() =>
      createLiveQueryCollection((q) =>
        q
          .from({ parent: parents.collection })
          .orderBy(({ parent }) => parent.id)
          .select(({ parent }) => {
            const childRows = q
              .from({ child: children.collection })
              .where(({ child }) => eq(child.parentGroup, parent.group))
              .where(({ child }) => lt(child.value, parent.threshold))
              .orderBy(({ child }) => child.id)
              .select(({ child }) => ({ id: child.id }))
            return { id: parent.id, ...includeInEveryForm(childRows) }
          }),
      ),
    )

    await runWithCleanup(live, [parents, children, grandchildren], async () => {
      await oracleAssertion(`lexical route preload`, () =>
        expect(live.preload()).resolves.toBeUndefined(),
      )
      for (const parent of parents.collection.toArray) {
        oracleAssertion(`lexical route public rows`, () =>
          expectEveryForm(
            live.get(parent.id)!,
            ids,
            expectedThresholdChildIds(parents, children, parent.id),
          ),
        )
      }

      parents.write(`update`, { id: 1, group: 1, threshold: 4 })
      oracleAssertion(`lexical route rows after parent update`, () =>
        expectEveryForm(
          live.get(1)!,
          ids,
          expectedThresholdChildIds(parents, children, 1),
        ),
      )
      oracleAssertion(`lexical peer rows after parent update`, () =>
        expectEveryForm(
          live.get(2)!,
          ids,
          expectedThresholdChildIds(parents, children, 2),
        ),
      )

      children.write(`insert`, {
        id: 30,
        parentGroup: 1,
        group: 30,
        value: 2,
      })
      for (const parent of parents.collection.toArray) {
        oracleAssertion(`lexical route rows after child insert`, () =>
          expectEveryForm(
            live.get(parent.id)!,
            ids,
            expectedThresholdChildIds(parents, children, parent.id),
          ),
        )
      }
    })
    return
  }

  const live = admitLexicalQuery(() =>
    createLiveQueryCollection((q) =>
      q
        .from({ parent: parents.collection })
        .orderBy(({ parent }) => parent.id)
        .select(({ parent }) => {
          const childRows = q
            .from({ child: children.collection })
            .where(({ child }) => eq(child.parentGroup, parent.group))
            .select(({ child }) => {
              const grandchildRows = q
                .from({ grandchild: grandchildren.collection })
                .where(({ grandchild }) =>
                  eq(grandchild.parentGroup, child.group),
                )
                .where(({ grandchild }) =>
                  lt(grandchild.value, parent.threshold),
                )
                .orderBy(({ grandchild }) => grandchild.id)
                .select(({ grandchild }) => ({ id: grandchild.id }))

              return {
                id: child.id,
                ...includeInEveryForm(grandchildRows),
              }
            })

          return { id: parent.id, ...includeInEveryForm(childRows) }
        }),
    ),
  )

  const projectOuterForm = (
    parentId: number,
    outerForm: MaterializationForm,
  ) => {
    const parentRow = live.get(parentId)!
    const outerRows =
      outerForm === `collection`
        ? parentRow.collection.values()
        : parentRow[outerForm]
    return [...outerRows].map((child) => ({
      id: child.id,
      grandchildren: readEveryForm(child, ids),
    }))
  }

  const assertNestedProduct = (parentId: number) => {
    const expectedRows = expectedNestedRows(
      parents,
      children,
      grandchildren,
      parentId,
    )
    for (const outerForm of materializationForms) {
      expect(projectOuterForm(parentId, outerForm)).toEqual(expectedRows)
    }
  }

  await runWithCleanup(live, [parents, children, grandchildren], async () => {
    await oracleAssertion(`lexical route preload`, () =>
      expect(live.preload()).resolves.toBeUndefined(),
    )
    assertNestedProduct(1)
    assertNestedProduct(2)

    parents.write(`update`, { id: 1, group: 1, threshold: 4 })
    assertNestedProduct(1)
    assertNestedProduct(2)

    grandchildren.write(`insert`, { id: 300, parentGroup: 10, value: 2 })
    assertNestedProduct(1)
    assertNestedProduct(2)
  })
}

// Law: an aggregate score is the children values plus the parent factor, added
// once per child inside the aggregate or once in total outside it.
function expectedAggregateScores(
  parents: ControlledCollection<{ id: number; group: number; factor: number }>,
  children: ControlledCollection<{
    id: number
    parentGroup: number
    value: number
  }>,
  placement: (typeof routeContextGrammar.aggregation.placements)[number],
  parentId: number,
) {
  const parent = parents.collection.get(parentId)!
  const total = children.collection.toArray
    .filter((child) => child.parentGroup === parent.group)
    .reduce((result, child) => result + child.value, 0)
  const childCount = children.collection.toArray.filter(
    (child) => child.parentGroup === parent.group,
  ).length
  return [
    placement === `inside-aggregate`
      ? total + childCount * parent.factor
      : total + parent.factor,
  ]
}

async function runAggregationCell({
  grouping,
  placement,
}: AggregationCell): Promise<void> {
  const name = `${grouping}-${placement}`
  const parents = createGrammarCollection(`aggregate-${name}-parents`, [
    { id: 1, group: 1, factor: 2 },
    { id: 2, group: 1, factor: -1 },
  ])
  const children = createGrammarCollection(`aggregate-${name}-children`, [
    { id: 10, parentGroup: 1, value: 1 },
    { id: 20, parentGroup: 1, value: 2 },
  ])
  const live = createLiveQueryCollection((q) =>
    q
      .from({ parent: parents.collection })
      .orderBy(({ parent }) => parent.id)
      .select(({ parent }) => {
        const correlated = q
          .from({ child: children.collection })
          .where(({ child }) => eq(child.parentGroup, parent.group))
        const rows =
          grouping === `explicit`
            ? correlated
                .groupBy(groupKeys(({ child }) => child.parentGroup))
                .select(({ child }) => ({
                  score:
                    placement === `inside-aggregate`
                      ? sum(add(child.value, parent.factor))
                      : add(sum(child.value), parent.factor),
                }))
            : correlated.select(({ child }) => ({
                score:
                  placement === `inside-aggregate`
                    ? sum(add(child.value, parent.factor))
                    : add(sum(child.value), parent.factor),
              }))
        return { id: parent.id, ...includeInEveryForm(rows) }
      }),
  )

  const project = (rows: Iterable<{ score: number }>) =>
    [...rows].map(({ score }) => score)

  await runWithCleanup(live, [parents, children], async () => {
    await live.preload()
    for (const parent of parents.collection.toArray) {
      expectEveryForm(
        live.get(parent.id)!,
        project,
        expectedAggregateScores(parents, children, placement, parent.id),
      )
    }

    parents.write(`update`, { id: 2, group: 1, factor: 3 })
    expectEveryForm(
      live.get(2)!,
      project,
      expectedAggregateScores(parents, children, placement, 2),
    )
    expectEveryForm(
      live.get(1)!,
      project,
      expectedAggregateScores(parents, children, placement, 1),
    )

    children.write(`insert`, { id: 30, parentGroup: 1, value: 4 })
    for (const parent of parents.collection.toArray) {
      expectEveryForm(
        live.get(parent.id)!,
        project,
        expectedAggregateScores(parents, children, placement, parent.id),
      )
    }
  })
}

type CandidateRow = {
  id: number
  parentGroup: number
  value: number
}

// Law: each phase selects, for each parent, the candidate rows of its
// correlated group that the phase admits; the phase value uses the parent
// parameter.
function expectedCandidateRows(
  parents: ControlledCollection<{
    id: number
    group: number
    parameter: number
  }>,
  modelRows: ReadonlyMap<number, CandidateRow>,
  leftModelIds: ReadonlySet<number>,
  { boundary, phase }: Pick<RecursiveSourceCell, `boundary` | `phase`>,
  parentId: number,
) {
  const parent = parents.collection.get(parentId)!
  const correlated = [...modelRows.values()].filter(
    (candidate) => candidate.parentGroup === parent.group,
  )
  switch (phase) {
    case `filter`:
      return correlated
        .filter((candidate) => candidate.value <= parent.parameter)
        .map((candidate) => ({ id: candidate.id, value: candidate.id }))
    case `projection`:
      return correlated.map((candidate) => ({
        id: candidate.id,
        value: candidate.value + parent.parameter,
      }))
    case `aggregate`:
      return correlated.map((candidate) => ({
        id: candidate.id,
        value: 1 + parent.parameter,
      }))
    case `having`:
      return parent.parameter < 1
        ? correlated.map((candidate) => ({ id: candidate.id, value: 1 }))
        : []
    case `order-window`: {
      const partitions =
        boundary === `union-branch`
          ? [
              correlated.filter(({ id }) => leftModelIds.has(id)),
              correlated.filter(({ id }) => !leftModelIds.has(id)),
            ]
          : [correlated]
      return partitions.flatMap((partition) =>
        partition
          .sort(
            (leftRow, rightRow) =>
              leftRow.value * parent.parameter -
                rightRow.value * parent.parameter || leftRow.id - rightRow.id,
          )
          .slice(0, 1)
          .map((candidate) => ({ id: candidate.id, value: candidate.id })),
      )
    }
  }
}

async function runRecursiveSourceCell({
  boundary,
  phase,
}: RecursiveSourceCell): Promise<void> {
  const name = `${boundary}-${phase}`
  // The order-window cell gives two parents opposite sort directions over the
  // same candidates. Routing only after the window would select the same rows
  // for both parents and fail the initial public-result comparison.
  const initialParameter =
    phase === `order-window`
      ? [1, -1]
      : phase === `projection` || phase === `aggregate`
        ? [10, 20]
        : phase === `having`
          ? [0, 1]
          : [1, 2]
  const parents = createGrammarCollection(`recursive-${name}-parents`, [
    { id: 1, group: 1, parameter: initialParameter[0]! },
    { id: 2, group: 1, parameter: initialParameter[1]! },
  ])
  const initialCandidates: Array<CandidateRow> = [
    { id: 10, parentGroup: 1, value: 1 },
    { id: 20, parentGroup: 1, value: 2 },
    { id: 30, parentGroup: 1, value: 3 },
    { id: 40, parentGroup: 1, value: 4 },
  ]
  const candidates = createGrammarCollection(
    `recursive-${name}-candidates`,
    initialCandidates,
  )
  const left = createGrammarCollection(
    `recursive-${name}-left`,
    initialCandidates.filter(({ id }) => id % 20 === 10),
  )
  const right = createGrammarCollection(
    `recursive-${name}-right`,
    initialCandidates.filter(({ id }) => id % 20 === 0),
  )
  const anchors = createGrammarCollection(`recursive-${name}-anchors`, [
    ...initialCandidates.map(({ id, parentGroup }) => ({ id, parentGroup })),
    { id: 50, parentGroup: 1 },
  ])

  const live = createLiveQueryCollection((q) =>
    q
      .from({ parent: parents.collection })
      .orderBy(({ parent }) => parent.id)
      .select(({ parent }) => {
        const buildCandidates = (source: Collection<CandidateRow>) => {
          const correlated = q
            .from({ candidate: source })
            .where(({ candidate }) => eq(candidate.parentGroup, parent.group))
          switch (phase) {
            case `filter`:
              return correlated
                .where(({ candidate }) =>
                  lte(candidate.value, parent.parameter),
                )
                .select(({ candidate }) => ({
                  id: candidate.id,
                  parentGroup: candidate.parentGroup,
                  value: candidate.id,
                }))
            case `projection`:
              return correlated.select(({ candidate }) => ({
                id: candidate.id,
                parentGroup: candidate.parentGroup,
                value: add(candidate.value, parent.parameter),
              }))
            case `aggregate`:
              return correlated
                .groupBy(
                  groupKeys(({ candidate }) => [
                    candidate.id,
                    candidate.parentGroup,
                  ]),
                )
                .select(({ candidate }) => ({
                  id: candidate.id,
                  parentGroup: candidate.parentGroup,
                  value: add(count(candidate.id), parent.parameter),
                }))
            case `having`:
              return correlated
                .groupBy(
                  groupKeys(({ candidate }) => [
                    candidate.id,
                    candidate.parentGroup,
                  ]),
                )
                .having(({ candidate }) =>
                  gt(count(candidate.id), parent.parameter),
                )
                .select(({ candidate }) => ({
                  id: candidate.id,
                  parentGroup: candidate.parentGroup,
                  value: count(candidate.id),
                }))
            case `order-window`:
              return correlated
                .orderBy(({ candidate }) =>
                  multiply(candidate.value, parent.parameter),
                )
                .orderBy(({ candidate }) => candidate.id)
                .limit(1)
                .select(({ candidate }) => ({
                  id: candidate.id,
                  parentGroup: candidate.parentGroup,
                  value: candidate.id,
                }))
          }
        }

        // unionAll branches must use distinct lexical aliases. Keep these two
        // adapters explicit so the grammar exercises the public builder rules
        // without erasing their types behind a cast.
        const buildLeftCandidates = () => {
          const correlated = q
            .from({ leftCandidate: left.collection })
            .where(({ leftCandidate }) =>
              eq(leftCandidate.parentGroup, parent.group),
            )
          switch (phase) {
            case `filter`:
              return correlated
                .where(({ leftCandidate }) =>
                  lte(leftCandidate.value, parent.parameter),
                )
                .select(({ leftCandidate }) => ({
                  id: leftCandidate.id,
                  parentGroup: leftCandidate.parentGroup,
                  value: leftCandidate.id,
                }))
            case `projection`:
              return correlated.select(({ leftCandidate }) => ({
                id: leftCandidate.id,
                parentGroup: leftCandidate.parentGroup,
                value: add(leftCandidate.value, parent.parameter),
              }))
            case `aggregate`:
              return correlated
                .groupBy(
                  groupKeys(({ leftCandidate }) => [
                    leftCandidate.id,
                    leftCandidate.parentGroup,
                  ]),
                )
                .select(({ leftCandidate }) => ({
                  id: leftCandidate.id,
                  parentGroup: leftCandidate.parentGroup,
                  value: add(count(leftCandidate.id), parent.parameter),
                }))
            case `having`:
              return correlated
                .groupBy(
                  groupKeys(({ leftCandidate }) => [
                    leftCandidate.id,
                    leftCandidate.parentGroup,
                  ]),
                )
                .having(({ leftCandidate }) =>
                  gt(count(leftCandidate.id), parent.parameter),
                )
                .select(({ leftCandidate }) => ({
                  id: leftCandidate.id,
                  parentGroup: leftCandidate.parentGroup,
                  value: count(leftCandidate.id),
                }))
            case `order-window`:
              return correlated
                .orderBy(({ leftCandidate }) =>
                  multiply(leftCandidate.value, parent.parameter),
                )
                .orderBy(({ leftCandidate }) => leftCandidate.id)
                .limit(1)
                .select(({ leftCandidate }) => ({
                  id: leftCandidate.id,
                  parentGroup: leftCandidate.parentGroup,
                  value: leftCandidate.id,
                }))
          }
        }

        const buildRightCandidates = () => {
          const correlated = q
            .from({ rightCandidate: right.collection })
            .where(({ rightCandidate }) =>
              eq(rightCandidate.parentGroup, parent.group),
            )
          switch (phase) {
            case `filter`:
              return correlated
                .where(({ rightCandidate }) =>
                  lte(rightCandidate.value, parent.parameter),
                )
                .select(({ rightCandidate }) => ({
                  id: rightCandidate.id,
                  parentGroup: rightCandidate.parentGroup,
                  value: rightCandidate.id,
                }))
            case `projection`:
              return correlated.select(({ rightCandidate }) => ({
                id: rightCandidate.id,
                parentGroup: rightCandidate.parentGroup,
                value: add(rightCandidate.value, parent.parameter),
              }))
            case `aggregate`:
              return correlated
                .groupBy(
                  groupKeys(({ rightCandidate }) => [
                    rightCandidate.id,
                    rightCandidate.parentGroup,
                  ]),
                )
                .select(({ rightCandidate }) => ({
                  id: rightCandidate.id,
                  parentGroup: rightCandidate.parentGroup,
                  value: add(count(rightCandidate.id), parent.parameter),
                }))
            case `having`:
              return correlated
                .groupBy(
                  groupKeys(({ rightCandidate }) => [
                    rightCandidate.id,
                    rightCandidate.parentGroup,
                  ]),
                )
                .having(({ rightCandidate }) =>
                  gt(count(rightCandidate.id), parent.parameter),
                )
                .select(({ rightCandidate }) => ({
                  id: rightCandidate.id,
                  parentGroup: rightCandidate.parentGroup,
                  value: count(rightCandidate.id),
                }))
            case `order-window`:
              return correlated
                .orderBy(({ rightCandidate }) =>
                  multiply(rightCandidate.value, parent.parameter),
                )
                .orderBy(({ rightCandidate }) => rightCandidate.id)
                .limit(1)
                .select(({ rightCandidate }) => ({
                  id: rightCandidate.id,
                  parentGroup: rightCandidate.parentGroup,
                  value: rightCandidate.id,
                }))
          }
        }

        switch (boundary) {
          case `from-query-ref`: {
            const routed = q
              .from({ result: buildCandidates(candidates.collection) })
              .where(({ result }) => eq(result.parentGroup, parent.group))
              .select(({ result }) => ({
                id: result.id,
                value: result.value,
              }))
            return { id: parent.id, ...includeInEveryForm(routed) }
          }
          case `joined-query-ref`: {
            const routed = q
              .from({ anchor: anchors.collection })
              .innerJoin(
                { result: buildCandidates(candidates.collection) },
                ({ anchor, result }) => eq(anchor.id, result.id),
              )
              .where(({ anchor }) => eq(anchor.parentGroup, parent.group))
              .select(({ result }) => ({
                id: result.id,
                value: result.value,
              }))
            return { id: parent.id, ...includeInEveryForm(routed) }
          }
          case `union-branch`: {
            const routed = q
              .unionAll(buildLeftCandidates(), buildRightCandidates())
              .innerJoin({ anchor: anchors.collection }, ({ id, anchor }) =>
                eq(id, anchor.id),
              )
              .where(({ anchor }) => eq(anchor.parentGroup, parent.group))
              .select(({ id, value }) => ({ id, value }))
            return { id: parent.id, ...includeInEveryForm(routed) }
          }
        }
      }),
  )

  const modelRows = new Map(initialCandidates.map((row) => [row.id, row]))
  const leftModelIds = new Set(
    initialCandidates.filter(({ id }) => id % 20 === 10).map(({ id }) => id),
  )

  const project = (rows: Iterable<{ id: number; value: number }>) =>
    [...rows]
      .map(({ id, value }) => ({ id, value }))
      .sort((leftRow, rightRow) => leftRow.id - rightRow.id)
  const assertParents = () => {
    for (const parent of parents.collection.toArray) {
      expectEveryForm(
        live.get(parent.id)!,
        project,
        expectedCandidateRows(
          parents,
          modelRows,
          leftModelIds,
          { boundary, phase },
          parent.id,
        ),
      )
    }
  }

  await runWithCleanup(
    live,
    [parents, candidates, left, right, anchors],
    async () => {
      await live.preload()
      assertParents()

      const updatedParameter =
        phase === `order-window`
          ? -1
          : phase === `projection` || phase === `aggregate`
            ? 30
            : phase === `having`
              ? 1
              : 4
      parents.write(`update`, { id: 1, group: 1, parameter: updatedParameter })
      assertParents()

      if (phase === `having`) {
        // Keep the rejected cut above, then make the child continuation visible.
        parents.write(`update`, { id: 1, group: 1, parameter: 0 })
        assertParents()
      }

      const inserted = {
        id: 50,
        parentGroup: 1,
        value: phase === `filter` ? 1 : 5,
      }
      modelRows.set(inserted.id, inserted)
      if (boundary === `union-branch`) right.write(`insert`, inserted)
      else candidates.write(`insert`, inserted)
      assertParents()
    },
  )
}

// The independent occurrence is an authored field. Raw source IDs can repeat
// between branches, while the materialized Collection keeps separate keys.
type UnionCandidate = CandidateRow & { occurrence: number }

// A union of two candidate branches yields each correlated candidate value
// plus the parent parameter.
function expectedUnionRows(
  parents: ControlledCollection<{
    id: number
    group: number
    parameter: number
  }>,
  left: ControlledCollection<UnionCandidate>,
  right: ControlledCollection<UnionCandidate>,
  parentId: number,
) {
  const parent = parents.collection.get(parentId)!
  return [...left.collection.toArray, ...right.collection.toArray]
    .filter((candidate) => candidate.parentGroup === parent.group)
    .map((candidate) => ({
      id: candidate.id,
      occurrence: candidate.occurrence,
      value: candidate.value + parent.parameter,
    }))
    .sort((leftRow, rightRow) => leftRow.occurrence - rightRow.occurrence)
}

async function runUnionIdentityCell({
  form,
  keyDomain,
}: UnionIdentityCell): Promise<void> {
  const parents = createGrammarCollection(`identity-${form}-parents`, [
    { id: 1, group: 1, parameter: 10 },
    { id: 2, group: 1, parameter: 20 },
  ])
  const overlapping = keyDomain === `overlapping`
  const left = createGrammarCollection<UnionCandidate>(
    `identity-${form}-left`,
    [
      { id: 10, occurrence: 1, parentGroup: 1, value: 1 },
      ...(overlapping
        ? [{ id: 11, occurrence: 2, parentGroup: 1, value: 2 }]
        : []),
    ],
  )
  const right = createGrammarCollection<UnionCandidate>(
    `identity-${form}-right`,
    [
      {
        id: overlapping ? 10 : 20,
        occurrence: 3,
        parentGroup: 1,
        value: overlapping ? 3 : 2,
      },
    ],
  )
  const anchors = createGrammarCollection(`identity-${form}-anchors`, [
    { id: 10, parentGroup: 1 },
    ...(overlapping ? [] : [{ id: 20, parentGroup: 1 }]),
  ])
  const query = (q: InitialQueryBuilder) =>
    q
      .from({ parent: parents.collection })
      .orderBy(({ parent }) => parent.id)
      .select(({ parent }) => {
        const leftRows = q
          .from({ leftCandidate: left.collection })
          .select(({ leftCandidate }) => ({
            id: leftCandidate.id,
            occurrence: leftCandidate.occurrence,
            parentGroup: leftCandidate.parentGroup,
            value: add(leftCandidate.value, parent.parameter),
          }))
        const rightRows = q
          .from({ rightCandidate: right.collection })
          .select(({ rightCandidate }) => ({
            id: rightCandidate.id,
            occurrence: rightCandidate.occurrence,
            parentGroup: rightCandidate.parentGroup,
            value: add(rightCandidate.value, parent.parameter),
          }))
        const unionAllRows = () =>
          q
            .unionAll(leftRows, rightRows)
            .innerJoin(
              { anchor: anchors.collection },
              ({ id, parentGroup, anchor }) =>
                overlapping
                  ? eq(parentGroup, anchor.parentGroup)
                  : eq(id, anchor.id),
            )
            .where(({ anchor }) => eq(anchor.parentGroup, parent.group))
            .select(({ id, occurrence, value }) => ({
              id,
              occurrence,
              value,
            }))
        const unionFromRows = () =>
          q
            .unionAll({
              leftCandidate: left.collection,
              rightCandidate: right.collection,
            })
            .innerJoin(
              { anchor: anchors.collection },
              ({ leftCandidate, rightCandidate, anchor }) =>
                overlapping
                  ? eq(
                      coalesce(
                        leftCandidate.parentGroup,
                        rightCandidate.parentGroup,
                      ),
                      anchor.parentGroup,
                    )
                  : eq(
                      coalesce(leftCandidate.id, rightCandidate.id),
                      anchor.id,
                    ),
            )
            .where(({ anchor }) => eq(anchor.parentGroup, parent.group))
            .select(({ leftCandidate, rightCandidate }) => ({
              id: coalesce(leftCandidate.id, rightCandidate.id),
              occurrence: coalesce(
                leftCandidate.occurrence,
                rightCandidate.occurrence,
              ),
              value: add(
                coalesce(leftCandidate.value, rightCandidate.value),
                parent.parameter,
              ),
            }))
        if (form === `union-from-query-refs`) {
          const routed = q
            .unionAll({ leftRef: leftRows, rightRef: rightRows })
            .innerJoin(
              { anchor: anchors.collection },
              ({ leftRef, rightRef, anchor }) =>
                overlapping
                  ? eq(
                      coalesce(leftRef.parentGroup, rightRef.parentGroup),
                      anchor.parentGroup,
                    )
                  : eq(coalesce(leftRef.id, rightRef.id), anchor.id),
            )
            .where(({ anchor }) => eq(anchor.parentGroup, parent.group))
            .select(({ leftRef, rightRef }) => ({
              id: coalesce(leftRef.id, rightRef.id),
              occurrence: coalesce(leftRef.occurrence, rightRef.occurrence),
              value: coalesce(leftRef.value, rightRef.value),
            }))
          return { id: parent.id, ...includeInEveryForm(routed) }
        }
        return form === `union-all`
          ? { id: parent.id, ...includeInEveryForm(unionAllRows()) }
          : { id: parent.id, ...includeInEveryForm(unionFromRows()) }
      })
  const buildLive = () => createLiveQueryCollection(query)

  const sources = [parents, left, right, anchors]
  let live: ReturnType<typeof buildLive>
  try {
    live = buildLive()
  } catch (error) {
    await Promise.all(sources.map(({ collection }) => collection.cleanup()))
    rejectAt(
      `routed union construction`,
      new Error(`A valid routed union must compile.`, { cause: error }),
    )
  }

  const project = (
    rows: Iterable<{ id: number; occurrence: number; value: number }>,
  ) =>
    [...rows]
      .map(({ id, occurrence, value }) => ({ id, occurrence, value }))
      .sort((leftRow, rightRow) => leftRow.occurrence - rightRow.occurrence)
  const keys = (parentId: number) => {
    const collection = live.get(parentId)!.collection
    return new Map(
      collection.toArray.map((row) => [
        row.occurrence,
        collection.getKeyFromItem(row),
      ]),
    )
  }
  const assertParents = () => {
    for (const parent of parents.collection.toArray) {
      oracleAssertion(`routed union public rows`, () =>
        expectEveryForm(
          live.get(parent.id)!,
          project,
          expectedUnionRows(parents, left, right, parent.id),
        ),
      )
    }
  }
  const assertRouteIndependentKeys = () =>
    oracleAssertion(`routed union public key identity`, () =>
      expect(keys(2)).toEqual(keys(1)),
    )

  await runWithCleanup(live, sources, async () => {
    const failure = await live.preload().then(
      () => undefined,
      (error: unknown) => error,
    )
    oracleAssertion(`routed union preload`, () => {
      expect(
        failure,
        `a valid routed union preloads distinct occurrences`,
      ).toBeUndefined()
    })
    assertParents()
    assertRouteIndependentKeys()
    const initialKeys = keys(1)
    expect(new Set(initialKeys.values()).size).toBe(overlapping ? 3 : 2)

    parents.write(`update`, { id: 1, group: 1, parameter: 30 })
    assertParents()
    oracleAssertion(`routed union keys after parent update`, () =>
      expect(keys(1)).toEqual(initialKeys),
    )
    assertRouteIndependentKeys()

    right.write(`update`, {
      id: overlapping ? 10 : 20,
      occurrence: 3,
      parentGroup: 1,
      value: 5,
    })
    assertParents()
    oracleAssertion(`routed union keys after child update`, () =>
      expect(keys(1)).toEqual(initialKeys),
    )
    assertRouteIndependentKeys()

    if (form !== `union-from` || !overlapping) return
    const grouped = createLiveQueryCollection((q) =>
      q
        .from({ parent: parents.collection })
        .orderBy(({ parent }) => parent.id)
        .select(({ parent }) => ({
          id: parent.id,
          groups: toArray(
            q
              .unionAll({ left: left.collection, right: right.collection })
              .innerJoin(
                { anchor: anchors.collection },
                ({ left, right, anchor }) =>
                  eq(
                    coalesce(left.parentGroup, right.parentGroup),
                    anchor.parentGroup,
                  ),
              )
              .where(({ anchor }) => eq(anchor.parentGroup, parent.group))
              .groupBy(groupKeys(({ anchor }) => anchor.parentGroup))
              .select(({ anchor }) => ({
                group: anchor.parentGroup,
                count: add(count(anchor.id), parent.parameter),
              })),
          ),
        })),
    )
    try {
      await grouped.preload()
      oracleAssertion(`grouped source union routes`, () =>
        expect(
          grouped.toArray.map(({ id, groups }) => ({
            id,
            groups: groups.map(({ group, count }) => ({ group, count })),
          })),
        ).toEqual(
          parents.collection.toArray.map((parent) => ({
            id: parent.id,
            groups: [
              {
                group: parent.group,
                count:
                  expectedUnionRows(parents, left, right, parent.id).length +
                  parent.parameter,
              },
            ],
          })),
        ),
      )
    } finally {
      await grouped.cleanup()
    }
  })
}

type DerivedCandidateRow = {
  id: number
  value: number | null
}

// Law: a derived value joins each anchor whose value equals a non-null
// candidate value and whose parent group is the parent group.
function expectedDerivedRows(
  parents: ControlledCollection<{ id: number; group: number }>,
  modelRows: ReadonlyMap<number, DerivedCandidateRow>,
  anchors: ControlledCollection<{
    id: number
    parentGroup: number
    value: number
  }>,
  parentId: number,
) {
  const parent = parents.collection.get(parentId)!
  return [...modelRows.values()]
    .flatMap((candidate) =>
      anchors.collection.toArray
        .filter(
          (anchor) =>
            candidate.value != null &&
            anchor.value === candidate.value &&
            anchor.parentGroup === parent.group,
        )
        .map((anchor) => ({ id: anchor.id, value: candidate.value })),
    )
    .sort((leftRow, rightRow) => leftRow.id - rightRow.id)
}

async function runDerivedResultCell({
  boundary,
  selection,
  domain,
}: DerivedResultCell): Promise<void> {
  const name = `${boundary}-${selection}-${domain}`
  const parents = createGrammarCollection(`derived-${name}-parents`, [
    { id: 1, group: 1 },
    { id: 2, group: 2 },
  ])
  const initialCandidates: Array<DerivedCandidateRow> = [
    { id: 10, value: 10 },
    { id: 15, value: domain === `nullable` ? null : 15 },
    { id: 20, value: 20 },
  ]
  const candidates = createGrammarCollection(
    `derived-${name}-candidates`,
    initialCandidates,
  )
  const left = createGrammarCollection(
    `derived-${name}-left`,
    initialCandidates.filter(({ id }) => id !== 20),
  )
  const right = createGrammarCollection(
    `derived-${name}-right`,
    initialCandidates.filter(({ id }) => id === 20),
  )
  const anchors = createGrammarCollection(`derived-${name}-anchors`, [
    { id: 100, parentGroup: 1, value: 10 },
    { id: 200, parentGroup: 2, value: 20 },
    { id: 300, parentGroup: 2, value: 30 },
  ])

  const live = createLiveQueryCollection((q) =>
    q
      .from({ parent: parents.collection })
      .orderBy(({ parent }) => parent.id)
      .select(({ parent }) => {
        if (boundary === `union-all`) {
          const leftRows = q.from({ leftCandidate: left.collection })
          const rightRows = q.from({ rightCandidate: right.collection })
          const values =
            selection === `expression`
              ? q.unionAll(
                  leftRows.select(({ leftCandidate }) =>
                    coalesce(leftCandidate.value, null),
                  ),
                  rightRows.select(({ rightCandidate }) =>
                    coalesce(rightCandidate.value, null),
                  ),
                )
              : q.unionAll(
                  leftRows.fn.select(
                    ({ leftCandidate }) => leftCandidate.value,
                  ),
                  rightRows.fn.select(
                    ({ rightCandidate }) => rightCandidate.value,
                  ),
                )
          const rows = q
            .from({ anchor: anchors.collection })
            .innerJoin({ value: values }, ({ anchor, value }) =>
              eq(anchor.value, value),
            )
            .where(({ anchor }) => eq(anchor.parentGroup, parent.group))
            .select(({ anchor, value }) => ({ id: anchor.id, value }))
          return { id: parent.id, ...includeInEveryForm(rows) }
        }

        if (selection === `expression`) {
          const values = q
            .from({ candidate: candidates.collection })
            .select(({ candidate }) => coalesce(candidate.value, null))
          if (boundary === `from-query-ref`) {
            const rows = q
              .from({ value: values })
              .innerJoin({ anchor: anchors.collection }, ({ value, anchor }) =>
                eq(value, anchor.value),
              )
              .where(({ anchor }) => eq(anchor.parentGroup, parent.group))
              .select(({ anchor, value }) => ({ id: anchor.id, value }))
            return { id: parent.id, ...includeInEveryForm(rows) }
          }

          const rows = q
            .from({ anchor: anchors.collection })
            .innerJoin({ value: values }, ({ anchor, value }) =>
              eq(anchor.value, value),
            )
            .where(({ anchor }) => eq(anchor.parentGroup, parent.group))
            .select(({ anchor, value }) => ({ id: anchor.id, value }))
          return { id: parent.id, ...includeInEveryForm(rows) }
        }

        const values = q
          .from({ candidate: candidates.collection })
          .fn.select(({ candidate }) => candidate.value)
        if (boundary === `from-query-ref`) {
          const rows = q
            .from({ value: values })
            .innerJoin({ anchor: anchors.collection }, ({ value, anchor }) =>
              eq(value, anchor.value),
            )
            .where(({ anchor }) => eq(anchor.parentGroup, parent.group))
            .select(({ anchor, value }) => ({ id: anchor.id, value }))
          return { id: parent.id, ...includeInEveryForm(rows) }
        }

        const rows = q
          .from({ anchor: anchors.collection })
          .innerJoin({ value: values }, ({ anchor, value }) =>
            eq(anchor.value, value),
          )
          .where(({ anchor }) => eq(anchor.parentGroup, parent.group))
          .select(({ anchor, value }) => ({ id: anchor.id, value }))
        return { id: parent.id, ...includeInEveryForm(rows) }
      }),
  )

  const modelRows = new Map(initialCandidates.map((row) => [row.id, row]))
  const project = (
    rows: Iterable<{ id: number; value: number | null | undefined }>,
  ) =>
    [...rows]
      .map(({ id, value }) => ({ id, value }))
      .sort((leftRow, rightRow) => leftRow.id - rightRow.id)
  const assertParents = () => {
    for (const parent of parents.collection.toArray) {
      expectEveryForm(
        live.get(parent.id)!,
        project,
        expectedDerivedRows(parents, modelRows, anchors, parent.id),
      )
    }
  }

  await runWithCleanup(
    live,
    [parents, candidates, left, right, anchors],
    async () => {
      await live.preload()
      assertParents()

      parents.write(`update`, { id: 1, group: 2 })
      assertParents()

      const updated = { id: 20, value: 30 }
      modelRows.set(updated.id, updated)
      if (boundary === `union-all`) right.write(`update`, updated)
      else candidates.write(`update`, updated)
      assertParents()
    },
  )
}

// Law: a join pairs a child with each tag whose key matches under the join side
// and whose route attachment matches the parent group.
function expectedJoinRows(
  parents: ControlledCollection<{ id: number; group: number; offset: number }>,
  children: ControlledCollection<{
    id: number
    parentGroup: number
    tagId: number
  }>,
  tags: ControlledCollection<{
    id: number
    parentGroup: number
    label: string
  }>,
  {
    keySide,
    correlationAttachment,
  }: Pick<JoinCell, `keySide` | `correlationAttachment`>,
  parentId: number,
) {
  const parent = parents.collection.get(parentId)!
  return children.collection.toArray
    .flatMap((child) =>
      tags.collection.toArray
        .filter((tag) => {
          const keyMatches =
            keySide === `main`
              ? tag.id === child.tagId + parent.offset
              : tag.id + parent.offset === child.tagId
          const routeMatches =
            correlationAttachment === `main`
              ? child.parentGroup === parent.group
              : tag.parentGroup === parent.group
          return keyMatches && routeMatches
        })
        .map((tag) => ({ id: child.id, value: tag.label })),
    )
    .sort((leftRow, rightRow) => leftRow.id - rightRow.id)
}

async function runJoinCell({
  keySide,
  correlationAttachment,
}: JoinCell): Promise<void> {
  const name = `${keySide}-${correlationAttachment}`
  const parents = createGrammarCollection(`join-${name}-parents`, [
    { id: 1, group: 1, offset: 0 },
    { id: 2, group: 2, offset: 1 },
  ])
  const children = createGrammarCollection(`join-${name}-children`, [
    { id: 10, parentGroup: 1, tagId: 2 },
    { id: 20, parentGroup: 2, tagId: 2 },
  ])
  const tags = createGrammarCollection(`join-${name}-tags`, [
    { id: 1, parentGroup: 2, label: `one` },
    { id: 2, parentGroup: 1, label: `two` },
    { id: 3, parentGroup: 2, label: `three` },
  ])
  const live = createLiveQueryCollection((q) =>
    q
      .from({ parent: parents.collection })
      .orderBy(({ parent }) => parent.id)
      .select(({ parent }) => {
        const joined =
          keySide === `main`
            ? q
                .from({ child: children.collection })
                .innerJoin({ tag: tags.collection }, ({ child, tag }) =>
                  eq(tag.id, add(child.tagId, parent.offset)),
                )
            : q
                .from({ child: children.collection })
                .innerJoin({ tag: tags.collection }, ({ child, tag }) =>
                  eq(add(tag.id, parent.offset), child.tagId),
                )
        const routed = (
          correlationAttachment === `main`
            ? joined.where(({ child }) => eq(child.parentGroup, parent.group))
            : joined.where(({ tag }) => eq(tag.parentGroup, parent.group))
        )
          .orderBy(({ child }) => child.id)
          .select(({ child, tag }) => ({ id: child.id, value: tag.label }))
        return { id: parent.id, ...includeInEveryForm(routed) }
      }),
  )

  const project = (rows: Iterable<{ id: number; value: string }>) =>
    [...rows].map(({ id, value }) => ({ id, value }))
  const assertParents = () => {
    for (const parent of parents.collection.toArray) {
      expectEveryForm(
        live.get(parent.id)!,
        project,
        expectedJoinRows(
          parents,
          children,
          tags,
          { keySide, correlationAttachment },
          parent.id,
        ),
      )
    }
  }

  await runWithCleanup(live, [parents, children, tags], async () => {
    await live.preload()
    assertParents()

    parents.write(`update`, { id: 1, group: 1, offset: 1 })
    assertParents()

    children.write(`insert`, { id: 30, parentGroup: 1, tagId: 2 })
    assertParents()
  })
}

// Law: the parent group and token select the children whose label is the
// included value under the parent alias or field name.
function expectedCollisionRows(
  parents: ControlledCollection<{ id: number; group: number; token: string }>,
  children: ControlledCollection<{
    id: number
    parentGroup: number
    token: string
    label: string
  }>,
) {
  const group = parents.collection.get(1)!.group
  return children.collection.toArray
    .filter(
      (child) =>
        child.parentGroup === group &&
        child.token === parents.collection.get(1)!.token,
    )
    .map((child) => ({ id: child.id, value: child.label }))
}

async function runNamespaceCollisionCell({
  location,
  boundary,
  name,
}: NamespaceCollisionCell): Promise<void> {
  const cellName = `collision-${location}-${boundary}-${name}`
  const parents = createGrammarCollection(`${cellName}-parents`, [
    { id: 1, group: 1, token: `one` },
  ])
  const children = createGrammarCollection(`${cellName}-children`, [
    { id: 10, parentGroup: 1, token: `one`, label: `one` },
    { id: 20, parentGroup: 2, token: `two`, label: `two` },
    { id: 11, parentGroup: 1, token: `two`, label: `group-only` },
    { id: 21, parentGroup: 2, token: `one`, label: `token-only` },
  ])
  const tags = createGrammarCollection(`${cellName}-tags`, [
    { id: 10 },
    { id: 20 },
    { id: 11 },
    { id: 21 },
  ])
  const live =
    location === `parent-alias`
      ? createLiveQueryCollection((q) =>
          q.from({ [name]: parents.collection }).select((sources) => {
            // This computed alias names the sole, non-optional main source.
            const parent = sources[name]!
            const correlated = q
              .from({ child: children.collection })
              .where(({ child }) =>
                and(
                  eq(child.parentGroup, parent.group),
                  eq(child.token, parent.token),
                ),
              )
            const forms = (() => {
              switch (boundary) {
                case `direct`:
                  return includeInEveryForm(
                    correlated.select(({ child }) => ({
                      id: child.id,
                      value: child.label,
                    })),
                  )
                case `query-ref`: {
                  const projected = correlated.select(({ child }) => ({
                    id: child.id,
                    parentGroup: child.parentGroup,
                    label: child.label,
                  }))
                  return includeInEveryForm(
                    q
                      .from({ result: projected })
                      .where(({ result }) =>
                        eq(result.parentGroup, parent.group),
                      )
                      .select(({ result }) => ({
                        id: result.id,
                        value: result.label,
                      })),
                  )
                }
                case `join`:
                  return includeInEveryForm(
                    correlated
                      .innerJoin({ tag: tags.collection }, ({ child, tag }) =>
                        eq(child.id, tag.id),
                      )
                      .select(({ child }) => ({
                        id: child.id,
                        value: child.label,
                      })),
                  )
                case `group`:
                  return includeInEveryForm(
                    correlated
                      .groupBy(
                        groupKeys(({ child }) => [child.id, child.label]),
                      )
                      .select(({ child }) => ({
                        id: child.id,
                        value: child.label,
                      })),
                  )
              }
            })()
            return { id: parent.id, ...forms }
          }),
        )
      : createLiveQueryCollection((q) =>
          q.from({ parent: parents.collection }).select(({ parent }) => {
            const correlated = q
              .from({ child: children.collection })
              .where(({ child }) =>
                and(
                  eq(child.parentGroup, parent.group),
                  eq(child.token, parent.token),
                ),
              )
            const forms = (() => {
              switch (boundary) {
                case `direct`:
                  return includeInEveryForm(
                    correlated.select(({ child }) => ({
                      id: child.id,
                      [name]: child.label,
                    })),
                  )
                case `query-ref`: {
                  const projected = correlated.select(({ child }) => ({
                    id: child.id,
                    parentGroup: child.parentGroup,
                    label: child.label,
                  }))
                  return includeInEveryForm(
                    q
                      .from({ result: projected })
                      .where(({ result }) =>
                        eq(result.parentGroup, parent.group),
                      )
                      .select(({ result }) => ({
                        id: result.id,
                        [name]: result.label,
                      })),
                  )
                }
                case `join`:
                  return includeInEveryForm(
                    correlated
                      .innerJoin({ tag: tags.collection }, ({ child, tag }) =>
                        eq(child.id, tag.id),
                      )
                      .select(({ child }) => ({
                        id: child.id,
                        [name]: child.label,
                      })),
                  )
                case `group`:
                  return includeInEveryForm(
                    correlated
                      .groupBy(
                        groupKeys(({ child }) => [child.id, child.label]),
                      )
                      .select(({ child }) => ({
                        id: child.id,
                        [name]: child.label,
                      })),
                  )
              }
            })()
            return { id: parent.id, ...forms }
          }),
        )

  const project = (rows: Iterable<Record<string, unknown>>) =>
    [...rows].map((row) => ({
      id: row.id,
      value: location === `parent-alias` ? row.value : row[name],
    }))
  const assertCurrent = () =>
    expectEveryForm(
      live.get(1)! as MaterializedForms<Record<string, unknown>>,
      project,
      expectedCollisionRows(parents, children),
    )

  await runWithCleanup(live, [parents, children, tags], async () => {
    await live.preload()
    assertCurrent()

    parents.write(`update`, { id: 1, group: 2, token: `two` })
    assertCurrent()

    children.write(`update`, {
      id: 20,
      parentGroup: 2,
      token: `two`,
      label: `updated`,
    })
    assertCurrent()
  })
}

class PublicSurfaceBox {
  readonly map: Map<string, unknown>
  readonly set: Set<unknown>

  constructor(readonly row: unknown) {
    this.map = new Map([[`row`, row]])
    this.set = new Set([row])
  }
}

async function runPublicSurfaceCell({
  shape,
}: PublicSurfaceCell): Promise<void> {
  const callbackRows: Array<unknown> = []
  const parents = createGrammarCollection(`surface-${shape}-parents`, [
    { id: 1, group: 1 },
  ])
  const first = new Date(`2026-01-01T00:00:00.000Z`)
  const second = new Date(`2026-01-02T00:00:00.000Z`)
  const third = new Date(`2026-01-03T00:00:00.000Z`)
  const firstPayload = { token: `first` }
  const secondPayload = { token: `second` }
  const userSymbol = Symbol(`user-owned`)
  const createAdversarialPayload = (marker: string) => {
    const value: {
      safe: string
      __proto__: { marker: string }
      row?: unknown
    } = { safe: marker, [`__proto__`]: { marker } }
    return value
  }
  const firstAdversarial = createAdversarialPayload(`first`)
  const secondAdversarial = createAdversarialPayload(`second`)
  const children = createGrammarCollection(`surface-${shape}-children`, [
    {
      id: 10,
      parentGroup: 1,
      value: first,
      payload: firstPayload,
      adversarial: firstAdversarial,
      symbols: { [userSymbol]: `first` },
      label: `ten`,
    },
    {
      id: 20,
      parentGroup: 2,
      value: second,
      payload: secondPayload,
      adversarial: secondAdversarial,
      symbols: { [userSymbol]: `second` },
      label: `twenty`,
    },
  ])
  const candidates = createGrammarCollection(`surface-${shape}-candidates`, [
    { id: 10, value: first },
    { id: 20, value: second },
  ])
  const anchors = createGrammarCollection(`surface-${shape}-anchors`, [
    { id: 100, parentGroup: 1, value: first },
    { id: 200, parentGroup: 2, value: second },
    { id: 300, parentGroup: 2, value: third },
  ])
  const tags = createGrammarCollection(`surface-${shape}-tags`, [
    { id: 1000, childId: 10, label: `first` },
    { id: 2000, childId: 20, label: `second` },
  ])

  const live = createLiveQueryCollection((q) =>
    q.from({ parent: parents.collection }).select(({ parent }) => {
      if (shape === `object-query-ref-scalar`) {
        const values = q
          .from({ candidate: candidates.collection })
          .fn.select(({ candidate }) => candidate.value)
        const rows = q
          .from({ anchor: anchors.collection })
          .innerJoin({ value: values }, ({ anchor, value }) =>
            eq(anchor.value, value),
          )
          .where(({ anchor }) => eq(anchor.parentGroup, parent.group))
          .select(({ anchor, value }) => ({ id: anchor.id, value }))
        return { id: parent.id, ...includeInEveryForm(rows) }
      }

      const correlated = q
        .from({ child: children.collection })
        .where(({ child }) => eq(child.parentGroup, parent.group))
      if (shape === `nested-functional-spread`) {
        const rows = correlated.fn.select((row) => ({
          id: row.child.id,
          nested: { ...row },
        }))
        return { id: parent.id, ...includeInEveryForm(rows) }
      }

      if (shape === `opaque-wrapper`) {
        const rows = correlated.fn
          .where((row) => {
            callbackRows.push(row)
            return true
          })
          .fn.select((row) => ({
            id: row.child.id,
            box: new PublicSurfaceBox(row),
          }))
        return { id: parent.id, ...includeInEveryForm(rows) }
      }

      if (shape === `functional-having-input`) {
        const rows = correlated
          .groupBy(groupKeys(({ child }) => child.parentGroup))
          .select(({ child }) => ({
            parentGroup: child.parentGroup,
            total: count(child.id),
          }))
          .fn.having((row) => {
            callbackRows.push(row)
            return true
          })
        return { id: parent.id, ...includeInEveryForm(rows) }
      }

      if (shape === `nested-reference`) {
        const rows = correlated.select(({ child }) => ({
          id: child.id,
          payload: child.payload,
        }))
        return { id: parent.id, ...includeInEveryForm(rows) }
      }

      if (shape === `adversarial-key`) {
        const rows = correlated.fn.select((row) => {
          const payload = createAdversarialPayload(row.child.adversarial.safe)
          payload.row = row
          return { id: row.child.id, payload }
        })
        return { id: parent.id, ...includeInEveryForm(rows) }
      }

      if (shape === `user-symbol`) {
        const rows = correlated.fn.select((row) => ({
          id: row.child.id,
          payload: { ...row.child.symbols, row },
        }))
        return { id: parent.id, ...includeInEveryForm(rows) }
      }

      const rows = correlated.innerJoin(
        { tag: tags.collection },
        ({ child, tag }) => eq(child.id, tag.childId),
      )
      return { id: parent.id, ...includeInEveryForm(rows) }
    }),
  )

  const assertCurrent = () => {
    oracleAssertion(`public surface parent rows`, () =>
      expect(live.toArray.map(({ id }) => id)).toEqual([1]),
    )
    const forms = live.get(1)!
    const rowsByForm = [
      [...forms.collection.values()],
      [...forms.array],
      [...forms.materialized],
    ]
    for (const rows of rowsByForm) {
      oracleAssertion(`public surface child row count`, () =>
        expect(rows).toHaveLength(1),
      )
      for (const row of rows) {
        expectNoPrivateSymbolsDeep(row, new Set([userSymbol]))
      }
    }
    // Retain earlier callback values: later graph work must not contaminate
    // objects already handed to user code with private route metadata.
    for (const row of callbackRows) {
      expectNoPrivateSymbolsDeep(row, new Set([userSymbol]))
    }

    if (shape === `object-query-ref-scalar`) {
      const expected =
        parents.collection.get(1)!.group === 1
          ? [{ id: 100, value: first }]
          : candidates.collection.get(20)!.value === second
            ? [{ id: 200, value: second }]
            : [{ id: 300, value: third }]
      for (const rows of rowsByForm) {
        expect(rows).toHaveLength(1)
        expect((rows[0] as any).id).toBe(expected[0]!.id)
        expect((rows[0] as any).value).toBe(expected[0]!.value)
      }
      return
    }

    if (shape === `nested-functional-spread`) {
      const child =
        parents.collection.get(1)!.group === 1
          ? children.collection.get(10)!
          : children.collection.get(20)!
      for (const rows of rowsByForm) {
        expect(
          rows.map((row: any) => ({
            id: row.id,
            child: row.nested.child,
          })),
        ).toEqual([{ id: child.id, child }])
      }
      return
    }

    const child =
      parents.collection.get(1)!.group === 1
        ? children.collection.get(10)!
        : children.collection.get(20)!

    if (shape === `opaque-wrapper`) {
      for (const rows of rowsByForm) {
        expect(rows).toHaveLength(1)
        const row = rows[0] as any
        expect(row.box).toBeInstanceOf(PublicSurfaceBox)
        expect(row.box.row.child.id).toBe(child.id)
        expect(row.box.row.child.label).toBe(child.label)
        expect(row.box.map.get(`row`)).toBe(row.box.row)
        expect(row.box.set.has(row.box.row)).toBe(true)
      }
      return
    }

    if (shape === `nested-reference`) {
      for (const rows of rowsByForm) {
        expect((rows[0] as any).payload).toBe(child.payload)
      }
      return
    }

    if (shape === `functional-having-input`) {
      const total = children.collection.toArray.filter(
        ({ parentGroup }) => parentGroup === parents.collection.get(1)!.group,
      ).length
      for (const rows of rowsByForm) {
        expect(
          rows.map((row: any) => ({
            parentGroup: row.parentGroup,
            total: row.total,
          })),
        ).toEqual([{ parentGroup: child.parentGroup, total }])
      }
      return
    }

    if (shape === `adversarial-key`) {
      for (const rows of rowsByForm) {
        const payload = (rows[0] as any).payload
        expect(Object.prototype.hasOwnProperty.call(payload, `__proto__`)).toBe(
          true,
        )
        expect(Object.getPrototypeOf(payload)).toBe(Object.prototype)
        expect(payload.__proto__).toEqual({
          marker: child.adversarial.__proto__.marker,
        })
        expect(payload.row.child.id).toBe(child.id)
      }
      return
    }

    if (shape === `user-symbol`) {
      for (const [index, rows] of rowsByForm.entries()) {
        expect(
          (rows[0] as any).payload[userSymbol],
          materializationForms[index],
        ).toBe(child.symbols[userSymbol])
        expect((rows[0] as any).payload.row.child.id).toBe(child.id)
      }
      return
    }

    const tag = tags.collection.toArray.find(
      ({ childId }) => childId === child.id,
    )!
    for (const rows of rowsByForm) {
      expect(
        rows.map((row: any) => ({ child: row.child, tag: row.tag })),
      ).toEqual([{ child, tag }])
    }
  }

  await runWithCleanup(
    live,
    [parents, children, candidates, anchors, tags],
    async () => {
      await live.preload()
      assertCurrent()

      parents.write(`update`, { id: 1, group: 2 })
      assertCurrent()

      if (shape === `object-query-ref-scalar`) {
        candidates.write(`update`, { id: 20, value: third })
      } else if (shape === `functional-having-input`) {
        children.write(`insert`, {
          id: 30,
          parentGroup: 2,
          value: third,
          payload: { token: `third` },
          adversarial: createAdversarialPayload(`third`),
          symbols: { [userSymbol]: `third` },
          label: `thirty`,
        })
      } else if (shape === `nested-reference`) {
        children.write(`update`, {
          ...children.collection.get(20)!,
          payload: { token: `updated` },
        })
      } else if (shape === `adversarial-key`) {
        children.write(`update`, {
          ...children.collection.get(20)!,
          adversarial: createAdversarialPayload(`updated`),
        })
      } else if (shape === `user-symbol`) {
        children.write(`update`, {
          ...children.collection.get(20)!,
          symbols: { [userSymbol]: `updated` },
        })
      } else {
        children.write(`update`, {
          ...children.collection.get(20)!,
          label: `updated`,
        })
      }
      assertCurrent()
    },
  )
}

/**
 * Whole-row and spread selection preserve enumerable own source data fields,
 * including inherited-name shadows and user symbols. Authority: live-queries.md's
 * "Include all user fields" and ARCHITECTURE.md's public-boundary preservation.
 * Authored alias paths retain their separate restrictions. These keys are data.
 *
 * The independent model constructs immutable scalar-version rows. Every key
 * crosses absent, admitted, own undefined, omitted, and readmitted stages at
 * both root and nested locations. A version field forces every stage through
 * change-event equality. The source assertion proves admission before querying.
 * Root Collections and all three correlated forms use the same comparison at
 * the synchronous source-write cut. No asynchronous or descriptor claim is
 * added by this finite field-data family.
 */
function selectPublicFields(
  q: InitialQueryBuilder,
  source: Collection<PublicFieldRow>,
  cell: PublicFieldCell,
  group: number | RefLeaf<number> = 1,
) {
  const base = q
    .from({ row: source })
    .where(({ row }) => eq(row.parentGroup, group))
  if (cell.selection === `implicit`) return base
  if (cell.selection === `functional`)
    return base.fn.select(({ row }) => ({
      ...row,
      ...(cell.location === `nested` ? { payload: { ...row.payload } } : {}),
    }))
  if (cell.selection === `whole-row`)
    return cell.location === `root`
      ? base.select(({ row }) => row)
      : base.select(({ row }) => ({
          id: row.id,
          parentGroup: row.parentGroup,
          version: row.version,
          payload: row.payload,
        }))
  return cell.location === `root`
    ? base.select(({ row }) => ({ ...row }))
    : base.select(({ row }) => ({
        id: row.id,
        parentGroup: row.parentGroup,
        version: row.version,
        ...(cell.destination === `wrapper.toString`
          ? { wrapper: { toString: { ...row.payload } } }
          : { [cell.destination]: { ...row.payload } }),
      }))
}
async function runPublicFieldCell(cell: PublicFieldCell): Promise<void> {
  const paths = [`root`, ...materializationForms] as const
  const stages = [
    `initial-absence`,
    `admission`,
    `own-undefined`,
    `omission`,
    `readmission`,
  ]
  const reach = requiredIncludesObservations(grammarCellName(cell), [
    ...paths,
    ...stages,
  ])
  reach.beginHistory()
  const source = createControlledCollection(
    `public-field`,
    [expectedPublicField(cell, 0)],
    { rowUpdateMode: `full` },
  )
  const parents = createGrammarCollection(`public-field-parent`, [
    { id: 1, group: 1 },
  ])
  const root = createLiveQueryCollection((q) =>
    selectPublicFields(q, source.collection, cell),
  )
  const nested = createLiveQueryCollection((q) =>
    q.from({ parent: parents.collection }).select(({ parent }) => ({
      id: parent.id,
      ...includeInEveryForm(
        selectPublicFields(q, source.collection, cell, parent.group),
      ),
    })),
  )
  await runWithCleanup(root, [source, parents], () =>
    runWithCleanup(nested, [], async () => {
      await Promise.all([root.preload(), nested.preload()])
      const failures: Array<Error> = []
      for (const version of fieldStages) {
        if (version > 0)
          source.write(`update`, expectedPublicField(cell, version))
        const expected = expectedSelectedPublicField(cell, version)
        expectRowSnapshot(
          source.collection.get(10),
          expectedPublicField(cell, version),
          `source admitted fields`,
        )
        const compare = (rows: Iterable<unknown>, path: string) => {
          const values = [...rows]
          reach.reach(path)
          // A root mismatch must not prevent the correlated receiving paths
          // from reaching their own comparisons in this same history.
          try {
            expect(values, `complete ${path} result`).toHaveLength(1)
            expectRowSnapshot(values[0], expected, `${path} own data`)
            expectNoPrivateSymbolsDeep(values[0], new Set([publicFieldSymbol]))
          } catch (cause) {
            failures.push(new Error(`${path}, stage ${version}`, { cause }))
          }
        }
        compare(root.toArray, `root`)
        const forms = nested.get(1)!
        compare(forms.collection.values(), `collection`)
        compare(forms.array, `array`)
        compare(forms.materialized, `materialized`)
        reach.reach(stages[version]!)
      }
      if (failures.length)
        throw new AggregateError(failures, `Public source fields were lost`)
    }),
  )
  reach.assertReached()
}

// Each receiving path gets a fresh source. Sharing one source across four
// queries could let one corrupting projection supply another query's premise.
// The common history/checker owns scalar expectations and retained references;
// this driver supplies only real Core source writes and the selected public form.
async function runPublicFieldOverlapPaths(cell: PublicFieldOverlapCell) {
  const failures: Array<Error> = []
  for (const path of [`root`, ...materializationForms] as const) {
    const parents = createGrammarCollection(`overlap-parent`, [
      { id: 1, group: 1 },
    ])
    const host: PublicFieldOverlapHost = {
      name: `core.${path}`,
      makeSource<T extends { id: string }>(initialData: ReadonlyArray<T>) {
        const options = mockSyncCollectionOptions<T>({
          id: `overlap-${grammarCellName(cell)}-${path}`,
          getKey: (row) => row.id,
          initialData: [...initialData],
          rowUpdateMode: `full`,
        })
        const collection = createCollection(options)
        const write = (type: `insert` | `update` | `delete`, value: T) => {
          options.utils.begin()
          options.utils.write({ type, value })
          options.utils.commit()
        }
        return {
          collection,
          insert: (row: T) => write(`insert`, row),
          update: (row: T) => write(`update`, row),
          remove: (row: T) => write(`delete`, row),
        }
      },
      mount(build) {
        const live =
          path === `root`
            ? createLiveQueryCollection(build)
            : createLiveQueryCollection((q) =>
                q.from({ parent: parents.collection }).select(({ parent }) => ({
                  id: parent.id,
                  ...includeInEveryForm(
                    build(q).where(({ row }: { row: PublicFieldOverlapRow }) =>
                      eq(row.parentGroup, parent.group),
                    ),
                  ),
                })),
              )
        return {
          apply: (write) => {
            write()
            return Promise.resolve()
          },
          flush: () => live.preload(),
          unmount: () => {},
          collection: () => live,
          read: () =>
            path === `root` ? live.toArray : [...live.get(1)![path].values()],
        }
      },
    }
    try {
      await runPublicFieldOverlapCell(host, cell)
    } catch (cause) {
      failures.push(new Error(`${path}: overlapping projection`, { cause }))
    } finally {
      try {
        await parents.collection.cleanup()
      } catch (cause) {
        failures.push(new Error(`${path}: parent cleanup failed`, { cause }))
      }
    }
  }
  if (failures.length)
    throw new AggregateError(
      failures,
      `Overlapping source paths changed borrowed data or failed`,
    )
}

async function runGrammarCell(cell: GrammarCell): Promise<void> {
  switch (cell.family) {
    case `parent-projection`:
      return runParentProjectionCell(cell)
    case `correlation-domain`:
      return runCorrelationDomainCell(cell)
    case `lexical-scope`:
      return runLexicalScopeCell(cell)
    case `aggregation`:
      return runAggregationCell(cell)
    case `recursive-source`:
      return runRecursiveSourceCell(cell)
    case `join`:
      return runJoinCell(cell)
    case `union-identity`:
      return runUnionIdentityCell(cell)
    case `derived-result`:
      return runDerivedResultCell(cell)
    case `namespace-collision`:
      return runNamespaceCollisionCell(cell)
    case `public-field`:
      return runPublicFieldCell(cell)
    case `public-field-overlap`:
      return runPublicFieldOverlapPaths(cell)
    case `public-surface`:
      return runPublicSurfaceCell(cell)
  }
}

// Each grammar cell is checked against the models below. Each expectation is
// computed from the source Collections, not written as a value.
const routeContextLaw = `Each parent reference is discovered across nested includes, QueryRef sources, union branches, and joined sources, enters route identity, is attached before the first operator that evaluates it, and is preserved through later boundaries.`
const materializedInputLaw = `An inherited inline input keeps each parent's route: a child's membership depends only on its parent's group, and its nested array holds exactly the grandchildren naming it.`

// A directly correlated child has one source key even when its projected value
// depends on the parent. Each parent sees its own ordered slice. Parents that
// share a group can have distinct context, and a second group exposes a skip
// applied to the whole relation instead of separately to each route.
const directOrderedRouteLaw = `A direct ordered include applies its offset per parent route and preserves each visible child's source key across routes and parent context changes.`
const directOrderedWindows = [`offset only`, `offset with limit`] as const
const sharedChildState = `shared children after parent context changes`
type DirectOrderedHistory = {
  firstKey: number
  firstRank: number
  parameter: number
  parameterGap: number
  offset: number
  window: (typeof directOrderedWindows)[number]
}

const directOrderedHistory: fc.Arbitrary<DirectOrderedHistory> = fc.record({
  firstKey: fc.integer({ min: 1, max: 100 }),
  firstRank: fc.integer({ min: -10, max: 10 }),
  parameter: fc.integer({ min: -10, max: 10 }),
  parameterGap: fc.integer({ min: 1, max: 5 }),
  offset: fc.integer({ min: 1, max: 2 }),
  window: fc.constantFrom(...directOrderedWindows),
})

oracleProperty({
  id: `includes-context-transport.direct-ordered-routes`,
  law: {
    statement: directOrderedRouteLaw,
    authority: `Live-query ARCHITECTURE.md, Route-context transport, Weighted relations and public keys, and Nested materialization.`,
    limits: `A direct eager child, default numeric source keys, distinct ranks, a positive offset with or without a limit, and three parents in two groups. Compares the three public materializations and facade entry keys at preload and after parent and child writes.`,
  },
  owns: [`src/query/compiler/index.ts#compileQueryInternal`],
  histories: {
    arbitrary: directOrderedHistory,
    runs: 12,
    fixedSeeds: [2326],
    states: [...directOrderedWindows, sharedChildState],
    constructed: directOrderedWindows.map((window) => ({
      name: window,
      enters: [window, sharedChildState],
      build: (history: DirectOrderedHistory) => ({
        ...history,
        window,
      }),
    })),
  },
  resolve({ firstKey, firstRank, parameter, parameterGap, offset, window }) {
    const parents = [
      { id: 1, group: 1, parameter },
      { id: 2, group: 1, parameter: parameter + parameterGap },
      { id: 3, group: 2, parameter },
    ]
    const children = Array.from({ length: 2 * (offset + 2) }, (_, index) => ({
      id: firstKey + index,
      group: (index % 2) + 1,
      rank: firstRank + index,
    }))
    return {
      parents,
      children,
      offset,
      limit: window === `offset only` ? undefined : 1,
      window,
      parentUpdate: { ...parents[0]!, parameter: parameter + 2 * parameterGap },
      // Move the skipped first child past the end of its group's order.
      childUpdate: { ...children[0]!, rank: firstRank + children.length },
    }
  },
  model({ parents, children, offset, limit, parentUpdate, childUpdate }) {
    const page = (parentRows: typeof parents, childRows: typeof children) =>
      parentRows.map(({ id, group, parameter }) => {
        const eligible = childRows
          .filter((child) => child.group === group)
          .sort((a, b) => a.rank - b.rank)
          .slice(offset, limit === undefined ? undefined : offset + limit)
        const rows = eligible.map((child) => ({
          id: child.id,
          value: child.rank + parameter,
        }))
        return {
          id,
          forms: { collection: rows, array: rows, materialized: rows },
          keys: eligible.map((child) => child.id),
        }
      })
    const changedParents = parents.map((row) =>
      row.id === parentUpdate.id ? parentUpdate : row,
    )
    return {
      preload: page(parents, children),
      'parent update': page(changedParents, children),
      'child update': page(
        changedParents,
        children.map((row) => (row.id === childUpdate.id ? childUpdate : row)),
      ),
    }
  },
  async driver(
    { parents, children, offset, limit, window, parentUpdate, childUpdate },
    observe,
  ) {
    const parentSource = createGrammarCollection(
      `direct-order-parents`,
      parents,
    )
    const childSource = createGrammarCollection(
      `direct-order-children`,
      children,
    )
    const live = createLiveQueryCollection((q) =>
      q.from({ parent: parentSource.collection }).select(({ parent }) => {
        const ordered = q
          .from({ child: childSource.collection })
          .where(({ child }) => eq(child.group, parent.group))
          .orderBy(({ child }) => child.rank)
          .offset(offset)
          .select(({ child }) => ({
            id: child.id,
            value: add(child.rank, parent.parameter),
          }))
        return {
          id: parent.id,
          ...includeInEveryForm(
            limit === undefined ? ordered : ordered.limit(limit),
          ),
        }
      }),
    )
    // Compare the public cuts after preload and each synchronous source write.
    // The facade's installed keys are observable independently of row values.
    // The fixture owns numeric keys, so any other key type diverges regardless
    // of its serialization or the identity of its compile-time scope.
    const read = () =>
      live.toArray
        .map((row) => ({
          id: row.id,
          forms: readEveryForm(row, (rows) =>
            [...rows].map(({ id, value }) => ({ id, value })),
          ),
          keys: [...row.collection.keys()].map((key) =>
            typeof key === `number` ? key : null,
          ),
        }))
        .sort((a, b) => a.id - b.id)

    await runWithCleanup(live, [parentSource, childSource], async () => {
      await live.preload()
      observe(`preload`, read())
      parentSource.write(`update`, parentUpdate)
      const parentCut = read()
      observe(`parent update`, parentCut)
      const [first, second] = parentCut
      if (
        parentSource.collection.get(parentUpdate.id)?.parameter ===
          parentUpdate.parameter &&
        first?.forms.array.some((row) =>
          second?.forms.array.some(
            (other) => other.id === row.id && other.value !== row.value,
          ),
        )
      )
        observe(`reach`, sharedChildState)
      childSource.write(`update`, childUpdate)
      observe(`child update`, read())
      if (
        live.size === parents.length &&
        childSource.collection.get(childUpdate.id)?.rank === childUpdate.rank
      )
        observe(`reach`, window)
    })
  },
  check({ window }, trace, expected) {
    for (const checkpoint of [
      `preload`,
      `parent update`,
      `child update`,
    ] as const) {
      const actual = trace.find(
        (event) => event.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(expected[checkpoint]))
        return violation(
          checkpoint,
          `A parent received the wrong ordered child rows or facade keys.`,
          directOrderedRouteLaw,
          { actual, expected: expected[checkpoint] },
        )
    }
    for (const state of [window, sharedChildState])
      if (
        !trace.some(
          ({ checkpoint, value }) => checkpoint === `reach` && value === state,
        )
      )
        return violation(
          `reach`,
          `The history did not enter ${state}.`,
          directOrderedRouteLaw,
        )
    return pass
  },
  calibrations: directOrderedWindows.flatMap((window) =>
    [window, sharedChildState].map((state) => ({
      name: `${window}: rejects missing ${state} reach`,
      law: directOrderedRouteLaw,
      history: { constructed: window },
      corrupt: (trace) =>
        trace.filter(
          ({ checkpoint, value }) => checkpoint !== `reach` || value !== state,
        ),
    })),
  ),
})

// A routed flat union exports scalar values. Each parent route has its own
// multiset. DISTINCT removes equal selected values within that route, even
// when another parent selects the same values. A plain union keeps both.
const routedScalarUnionLaw = `A routed scalar union removes duplicate selected values within each parent route for DISTINCT and keeps both branch occurrences for plain UNION ALL.`
const unionScalarValues = [`equal`, `distinct`] as const
const unionScalarModes = [`with DISTINCT`, `without DISTINCT`] as const
const unionScalarRoutes = [
  `one route`,
  `different correlation keys`,
  `shared correlation key with different parent context`,
] as const
type UnionScalarHistory = {
  value: number
  gap: number
  values: (typeof unionScalarValues)[number]
  mode: (typeof unionScalarModes)[number]
  routes: (typeof unionScalarRoutes)[number]
}
const unionScalarStates = unionScalarRoutes.flatMap((routes) =>
  unionScalarValues.flatMap((values) =>
    unionScalarModes.map((mode) => ({
      routes,
      values,
      mode,
      name: `${routes}: ${values} values ${mode}`,
    })),
  ),
)

oracleProperty({
  id: `includes-context-transport.routed-scalar-distinct`,
  law: {
    statement: routedScalarUnionLaw,
    authority: `Live-query ARCHITECTURE.md, Route-context transport and weighted relations, and the public DISTINCT law in docs/guides/live-queries.md.`,
    limits: `One or two parent routes, two numeric scalar branches, a joined QueryRef, three public materializations, and preload plus one branch update. Two routes vary correlation keys at the same context or vary captured parent context at a shared correlation key.`,
  },
  owns: [`src/query/compiler/index.ts#compileQueryInternal`],
  histories: {
    arbitrary: fc.record({
      value: fc.integer({ min: -100, max: 100 }),
      gap: fc.integer({ min: 1, max: 20 }),
      values: fc.constantFrom(...unionScalarValues),
      mode: fc.constantFrom(...unionScalarModes),
      routes: fc.constantFrom(...unionScalarRoutes),
    }),
    runs: 12,
    fixedSeeds: [2326],
    states: unionScalarStates.map(({ name }) => name),
    constructed: unionScalarStates.map(({ routes, values, mode, name }) => ({
      name,
      enters: [name],
      build: (history: UnionScalarHistory) => ({
        ...history,
        routes,
        values,
        mode,
      }),
    })),
  },
  resolve({ value, gap, values, mode, routes }) {
    const other = value + gap
    const contextual =
      routes === `shared correlation key with different parent context`
    const parents = [{ id: 1, group: 1, parameter: other }]
    if (routes !== `one route`)
      parents.push({
        id: 2,
        group: contextual ? 1 : 2,
        parameter: contextual ? other + gap : other,
      })
    const different = contextual ? null : other
    const groups = [...new Set(parents.map(({ group }) => group))]
    return {
      mode,
      state: `${routes}: ${values} values ${mode}`,
      contextual,
      parents,
      left: { id: 10, value },
      right: { id: 20, value: values === `equal` ? value : different },
      updated: { id: 20, value: values === `equal` ? different : value },
      anchors: groups.flatMap((group) =>
        [value, other, other + gap].map((anchorValue, index) => ({
          id: group * 10 + index,
          group,
          value: anchorValue,
        })),
      ),
    }
  },
  model({ mode, left, right, updated, parents }) {
    const selected = (peer: typeof right) =>
      parents.map(({ id, parameter }) => {
        const rows = [left.value, peer.value ?? parameter]
        const values = (
          mode === `with DISTINCT` ? [...new Set(rows)] : rows
        ).sort((a, b) => a - b)
        return {
          id,
          forms: { collection: values, array: values, materialized: values },
        }
      })
    return { preload: selected(right), updated: selected(updated) }
  },
  async driver(
    { mode, state, left, right, updated, anchors, contextual, parents },
    observe,
  ) {
    const parentSource = createGrammarCollection(
      `scalar-distinct-parents`,
      parents,
    )
    const leftSource = createGrammarCollection(`scalar-distinct-left`, [left])
    const rightSource = createGrammarCollection(`scalar-distinct-right`, [
      right,
    ])
    const anchorSource = createGrammarCollection(
      `scalar-distinct-anchors`,
      anchors,
    )
    const live = createLiveQueryCollection((q) =>
      q.from({ parent: parentSource.collection }).select(({ parent }) => {
        const leftRows = q
          .from({ leftRow: leftSource.collection })
          .fn.select(({ leftRow }) => leftRow.value)
        const rightRows = q.from({ rightRow: rightSource.collection })
        // The contextual branch falls back to a captured parent value after
        // the source switches to null. The other branch keeps a common value.
        const union = contextual
          ? q.unionAll(
              leftRows,
              rightRows.select(({ rightRow }) =>
                coalesce(rightRow.value, parent.parameter),
              ),
            )
          : q.unionAll(
              leftRows,
              rightRows.fn.select(
                ({ rightRow }) => rightRow.value ?? left.value,
              ),
            )
        const values = mode === `with DISTINCT` ? union.distinct() : union
        const included = q
          .from({ anchor: anchorSource.collection })
          .innerJoin({ value: values }, ({ anchor, value }) =>
            eq(anchor.value, value),
          )
          .where(({ anchor }) => eq(anchor.group, parent.group))
          .select(({ value }) => ({ value }))
        return { id: parent.id, ...includeInEveryForm(included) }
      }),
    )
    const read = () =>
      live.toArray
        .map((parent) => ({
          id: parent.id,
          forms: readEveryForm(parent, (rows) =>
            [...rows].map(({ value }) => value).sort((a, b) => a - b),
          ),
        }))
        .sort((a, b) => a.id - b.id)
    await runWithCleanup(
      live,
      [parentSource, leftSource, rightSource, anchorSource],
      async () => {
        await live.preload()
        observe(`preload`, read())
        rightSource.write(`update`, updated)
        observe(`updated`, read())
        if (rightSource.collection.get(updated.id)?.value === updated.value)
          observe(`reach`, state)
      },
    )
  },
  check({ state }, trace, expected) {
    for (const checkpoint of [`preload`, `updated`] as const) {
      const actual = trace.find(
        (event) => event.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(expected[checkpoint]))
        return violation(
          checkpoint,
          `The routed union exported the wrong scalar multiplicity.`,
          routedScalarUnionLaw,
          { actual, expected: expected[checkpoint] },
        )
    }
    return trace.some(
      ({ checkpoint, value }) => checkpoint === `reach` && value === state,
    )
      ? pass
      : violation(
          `updated`,
          `The scalar branch update did not reach the query.`,
          routedScalarUnionLaw,
        )
  },
  calibrations: unionScalarStates.map(({ name }) => ({
    name: `${name}: rejects missing branch-update reach`,
    law: routedScalarUnionLaw,
    history: { constructed: name },
    corrupt: (trace) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

// An inherited include and a direct include can occupy distinct authored paths
// at the same level. The field name `undefined` is an ordinary user key.
const mixedRouteFieldsLaw = `Reprojected and direct include fields keep their own child relations for every authored field name.`
const directRouteFields = [`direct`, `undefined`] as const
type MixedRouteFieldsHistory = {
  field: (typeof directRouteFields)[number]
  first: number
  gap: number
}

oracleProperty({
  id: `includes-context-transport.mixed-route-fields`,
  law: {
    statement: mixedRouteFieldsLaw,
    authority: `Live-query ARCHITECTURE.md, Identity, Route-context transport, and Nested materialization.`,
    limits: `An inherited inline array through an authored FROM QueryRef beside a direct inline array, two literal field names, and distinct correlation values. Preload and one inherited-child write.`,
  },
  owns: [`src/query/compiler/index.ts#compileQueryInternal`],
  histories: {
    arbitrary: fc.record({
      field: fc.constantFrom(...directRouteFields),
      first: fc.integer({ min: 1, max: 100 }),
      gap: fc.integer({ min: 1, max: 20 }),
    }),
    runs: 12,
    fixedSeeds: [2326],
    states: directRouteFields,
    constructed: directRouteFields.map((field) => ({
      name: field,
      enters: [field],
      build: (history: MixedRouteFieldsHistory) => ({ ...history, field }),
    })),
  },
  resolve({ field, first, gap }) {
    return {
      field,
      parent: { id: first, group: first + gap },
      inherited: { id: first, parentId: first },
      direct: { id: first + gap, group: first + gap },
    }
  },
  model({ parent, inherited, direct }) {
    const shown = (parentId: number) => ({
      inherited: parentId === parent.id ? [inherited.id] : [],
      direct: direct.group === parent.group ? [direct.id] : [],
    })
    return { preload: shown(inherited.parentId), updated: shown(parent.group) }
  },
  async driver({ field, parent: parentRow, inherited, direct }, observe) {
    const parents = createGrammarCollection(`mixed-route-parents`, [parentRow])
    const inheritedSource = createGrammarCollection(`mixed-route-inherited`, [
      inherited,
    ])
    const directSource = createGrammarCollection(`mixed-route-direct`, [direct])
    const live = createLiveQueryCollection((q) => {
      const parentQuery = q
        .from({ parent: parents.collection })
        .select(({ parent }) => ({
          id: parent.id,
          group: parent.group,
          entries: toArray(
            q
              .from({ child: inheritedSource.collection })
              .where(({ child }) => eq(child.parentId, parent.id))
              .select(({ child }) => ({ id: child.id })),
          ),
        }))
      return q.from({ inner: parentQuery }).select(({ inner }) => ({
        id: inner.id,
        inherited: inner.entries,
        [field]: toArray(
          q
            .from({ child: directSource.collection })
            .where(({ child }) => eq(child.group, inner.group))
            .select(({ child }) => ({ id: child.id })),
        ),
      }))
    })
    const childIds = (value: unknown) =>
      Array.isArray(value) ? ids(value) : undefined
    const read = () => {
      const row = live.get(parentRow.id)
      return (
        row && {
          inherited: childIds(row.inherited),
          direct: childIds(row[field]),
        }
      )
    }
    await runWithCleanup(
      live,
      [parents, inheritedSource, directSource],
      async () => {
        await live.preload()
        observe(`preload`, read())
        inheritedSource.write(`update`, {
          ...inherited,
          parentId: parentRow.group,
        })
        observe(`updated`, read())
        if (
          inheritedSource.collection.get(inherited.id)?.parentId ===
          parentRow.group
        )
          observe(`reach`, field)
      },
    )
  },
  check({ field }, trace, expected) {
    for (const checkpoint of [`preload`, `updated`] as const) {
      const actual = trace.find(
        (event) => event.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(expected[checkpoint]))
        return violation(
          checkpoint,
          `The include fields did not retain their own child relations.`,
          mixedRouteFieldsLaw,
          { actual, expected: expected[checkpoint] },
        )
    }
    return trace.some(
      ({ checkpoint, value }) => checkpoint === `reach` && value === field,
    )
      ? pass
      : violation(
          `updated`,
          `The inherited-child write did not reach the query.`,
          mixedRouteFieldsLaw,
        )
  },
  calibrations: directRouteFields.map((field) => ({
    name: `${field}: rejects missing inherited-child update reach`,
    law: mixedRouteFieldsLaw,
    history: { constructed: field },
    corrupt: (trace) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

// Grammar cells are enumerated by name, because a public-field cell can hold a
// symbol key, which is not history data. Resolution finds the cell again.
const grammarCellsByName = new Map(
  grammarCells.map((cell) => [grammarCellName(cell), cell]),
)
// Two cells with one name would run as one history and resolve to the later
// cell, silently dropping the other from the enumeration. Every family's
// product, including each union form's distinct and overlapping key domains,
// must therefore name its cells apart; the overlapping cells are also
// declared states below.
if (grammarCellsByName.size !== grammarCells.length)
  throw new Error(
    `includes-context-transport.grammar: ${grammarCells.length - grammarCellsByName.size} grammar cells share a name`,
  )
const observationsOf = (cell: GrammarCell) =>
  cell.family === `public-field` || cell.family === `public-field-overlap`
    ? `root and correlated forms × field admission stages`
    : `every materialization form × parent/child updates`

describe(`correlated include route-context transport grammar`, () => {
  oracleProperty({
    id: `includes-context-transport.grammar`,
    law: {
      statement: routeContextLaw,
      authority: `Route-context transport in packages/db/src/query/live/ARCHITECTURE.md (discovery, route identity, attachment before evaluation, and preservation across recursive and join boundaries), stated at the start of this owner.`,
      limits: `Every declared route-context grammar cell, enumerated by name, over small finite source Collections, three public forms, and the listed updates.`,
    },
    owns: [
      `src/collection/index.ts#createCollection`,
      `src/query/compiler/index.ts#processFromClause`,
      `src/query/compiler/index.ts#processUnionAll`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
    ],
    histories: {
      enumerated: grammarCells.map(grammarCellName),
      states: [
        `union-from overlapping source keys`,
        `union-all overlapping source keys`,
        `union-from-query-refs overlapping source keys`,
        `grouped QueryRef undefined correlation`,
      ],
    },
    label: (name) =>
      `${name} × ${observationsOf(grammarCellsByName.get(name)!)}`,
    resolve: (name) => ({ cell: grammarCellsByName.get(name)! }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(routeContextLaw, plan, observe, async () => {
        await runGrammarCell(plan.cell)
        if (
          plan.cell.family === `union-identity` &&
          plan.cell.keyDomain === `overlapping`
        )
          observe(`reach`, `${plan.cell.form} overlapping source keys`)
        // A grouped QueryRef receives each parent route before grouping, so an
        // undefined or absent parent field reaches grouping as a route whose
        // correlation key is undefined.
        if (
          plan.cell.family === `correlation-domain` &&
          plan.cell.boundary === `grouped-query-ref` &&
          (plan.cell.state === `undefined` || plan.cell.state === `absent`)
        )
          observe(`reach`, `grouped QueryRef undefined correlation`)
      }),
    check: forwardAssertionJudgment,
  })
})

// Law: a compound join pairs a child with a peer when the first equality holds
// and the second equality holds with the parent parameter on the chosen side.
function expectedCompoundRows(
  children: ControlledCollection<{
    id: number
    group: number
    a: number
    b: number
  }>,
  peers: ControlledCollection<{ id: number; a: number; b: number }>,
  parentSide: `main` | `joined`,
  parent: { group: number; parameter: number },
) {
  return children.collection.toArray.flatMap((child) =>
    peers.collection.toArray
      .filter(
        (peer) =>
          child.group === parent.group &&
          child.a === peer.a &&
          (parentSide === `main`
            ? child.b + parent.parameter === peer.b
            : child.b === peer.b + parent.parameter),
      )
      .map((peer) => ({ id: child.id, peerId: peer.id })),
  )
}

const compoundJoinLaw = `A parent value used only in the second join equality is still route context, so each parent pairs children with peers by its own parameter.`

// The former case body, unchanged, for one boundary and parent side.
async function judgeCompoundParentContext(
  boundary: `direct` | `queryRef`,
  parentSide: `main` | `joined`,
): Promise<void> {
  const parents = createGrammarCollection(`compound-parents`, [
    { id: 1, group: 1, parameter: 1 },
    { id: 2, group: 1, parameter: 2 },
  ])
  const children = createGrammarCollection(`compound-children`, [
    { id: 10, group: 1, a: 1, b: 1 },
    { id: 11, group: 1, a: 1, b: 2 },
  ])
  const peers = createGrammarCollection(`compound-peers`, [
    { id: 20, a: 1, b: 2 },
    { id: 21, a: 1, b: 3 },
  ])
  let cleanupLive: () => Promise<void> = async () => {}
  await runWithCleanup(
    { cleanup: () => cleanupLive() },
    [parents, children, peers],
    async () => {
      const live = createLiveQueryCollection((q) =>
        q.from({ parent: parents.collection }).select(({ parent }) => {
          const base = q
            .from({ child: children.collection })
            .where(({ child }) => eq(child.group, parent.group))
          const joinCondition = ({
            child,
            peer,
          }: {
            child: {
              a: RefLeaf<number>
              b: RefLeaf<number>
            }
            peer: {
              a: RefLeaf<number>
              b: RefLeaf<number>
            }
          }) =>
            and(
              eq(child.a, peer.a),
              parentSide === `main`
                ? eq(add(child.b, parent.parameter), peer.b)
                : eq(child.b, add(peer.b, parent.parameter)),
            )
          const joined =
            boundary === `direct`
              ? base.innerJoin({ peer: peers.collection }, joinCondition)
              : base.innerJoin(
                  {
                    peer: q
                      .from({ peer: peers.collection })
                      .select(({ peer }) => ({
                        id: peer.id,
                        a: peer.a,
                        b: peer.b,
                      })),
                  },
                  joinCondition,
                )
          const rows = joined.select(({ child, peer }) => ({
            id: child.id,
            peerId: peer.id,
          }))
          return { id: parent.id, ...includeInEveryForm(rows) }
        }),
      )
      cleanupLive = () => live.cleanup()
      const project = (rows: Iterable<{ id: number; peerId: number }>) =>
        [...rows]
          .map(({ id, peerId }) => [id, peerId])
          .sort((a, b) => a[0]! - b[0]! || a[1]! - b[1]!)
      const check = () => {
        for (const parent of parents.collection.toArray) {
          const expected = expectedCompoundRows(
            children,
            peers,
            parentSide,
            parent,
          )
          expectEveryForm(live.get(parent.id)!, project, project(expected))
        }
      }
      await live.preload()
      check()
      parents.write(`update`, { id: 1, group: 1, parameter: -1 })
      check()
      peers.write(`update`, { id: 20, a: 1, b: 1 })
      check()
      children.write(`update`, { id: 10, group: 1, a: 1, b: 3 })
      check()
    },
  )
}

/**
 * A parent value used only in the second join equality is still route context.
 * Parents sharing the correlation key may disagree on that equality. This
 * extends the transport grammar with direct/joined QueryRef sources and a
 * parent operand on either side. The independent model enumerates source
 * pairs and adds the parent's parameter using ordinary numeric arithmetic.
 * All three public forms are checked after preload, parent updates, and child
 * updates. This bounded matrix makes no asynchronous publication claim.
 */
describe(`compound join parent context`, () => {
  oracleProperty({
    id: `includes-context-transport.compound-join`,
    law: {
      statement: compoundJoinLaw,
      authority: `Route-context transport in packages/db/src/query/live/ARCHITECTURE.md (discovery, route identity, attachment before evaluation, and preservation across recursive and join boundaries), stated at the start of this owner.`,
      limits: `The four enumerated direct/QueryRef by main/joined parent-side cells; no asynchronous publication claim.`,
    },
    owns: [
      `src/collection/index.ts#createCollection`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
    ],
    histories: ([`direct`, `queryRef`] as const).flatMap((boundary) =>
      ([`main`, `joined`] as const).map((parentSide) => ({
        boundary,
        parentSide,
      })),
    ),
    label: ({ boundary, parentSide }) =>
      `preserves the later parent operand through ${boundary}, ${parentSide}`,
    resolve: (cell) => ({ ...cell }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(compoundJoinLaw, plan, observe, () =>
        judgeCompoundParentContext(plan.boundary, plan.parentSide),
      ),
    check: forwardAssertionJudgment,
  })
})

/**
 * A functional projection consumes inherited inline includes before returning
 * its source row. That input materialization cannot end the surrounding parent
 * route. ARCHITECTURE.md's route-context transport and nested-propagation laws
 * require the selected child and grandchildren to reach the same parent bucket.
 * Callback inputs must still contain no compiler-owned symbols.
 *
 * This finite grammar crosses FROM/JOIN QueryRef placement, expression/direct
 * functional return, and toArray/materialize input. Every case reads all three
 * outer forms. Two disjoint buckets and a shared route distinguish lost context
 * from context reused for every parent. Parent moves, child moves, grandchild
 * updates, empty values and reactivation distinguish an initial-only repair.
 * A compiled Collection-valued callback input remains outside this legal
 * grammar. The checks cover synchronous eager-source writes, not async demand,
 * callback publication counts, ordering guarantees or metadata attribution.
 */
// materializedInputGrammar, its cells, model, and check live in
// includes-context-transport-model-oracle.ts.
async function runMaterializedInputCell({
  boundary,
  selection,
  input,
}: MaterializedInputCell): Promise<void> {
  const name = `${boundary}/${selection}/${input}`
  const modelParents = [
    { id: 1, group: 1 },
    { id: 2, group: 2 },
    { id: 3, group: 1 },
  ]
  const modelChildren: Array<MaterializedInputChild> = [
    { id: 10, parentGroup: 1 },
    { id: 11, parentGroup: 1 },
    { id: 20, parentGroup: 2 },
    { id: 30, parentGroup: 3 },
  ]
  const modelGrandchildren: Array<MaterializedInputGrandchild> = [
    { id: 100, childId: 10, label: `ten` },
    { id: 110, childId: 11, label: `eleven` },
    { id: 200, childId: 20, label: `twenty` },
    { id: 300, childId: 30, label: `unrouted` },
  ]
  const states = materializedInputGrammar.checkpoints.flatMap((checkpoint) =>
    materializationForms.flatMap((form) =>
      modelParents.map(({ id }) => `${checkpoint}/${form}/parent-${id}`),
    ),
  )
  if (selection === `functional`)
    states.push(`callback-group-1`, `callback-group-2`)
  const reach = requiredIncludesObservations(
    `materialized-input/${name}`,
    states,
  )
  reach.beginHistory()
  const parents = createGrammarCollection(
    `materialized-input-${name}-parents`,
    modelParents,
  )
  const children = createGrammarCollection(
    `materialized-input-${name}-children`,
    modelChildren,
  )
  const grandchildren = createGrammarCollection(
    `materialized-input-${name}-grandchildren`,
    modelGrandchildren,
  )
  const callbackInputs: Array<unknown> = []
  const recordInput = <T extends MaterializedInputRow>(row: T): T => {
    callbackInputs.push(row)
    if (row.parentGroup === 1 || row.parentGroup === 2)
      reach.reach(`callback-group-${row.parentGroup}`)
    return row
  }
  const live = createLiveQueryCollection((q) =>
    q.from({ parent: parents.collection }).select(({ parent }) => {
      const projected = q
        .from({ child: children.collection })
        .select(({ child }) => {
          const nested = q
            .from({ grandchild: grandchildren.collection })
            .where(({ grandchild }) => eq(grandchild.childId, child.id))
            .select(({ grandchild }) => ({
              id: grandchild.id,
              label: grandchild.label,
            }))
          return {
            id: child.id,
            parentGroup: child.parentGroup,
            grandchildren:
              input === `array` ? toArray(nested) : materialize(nested),
          }
        })
      const correlated =
        boundary === `from-query-ref`
          ? q
              .from({ result: projected })
              .where(({ result }) => eq(result.parentGroup, parent.group))
          : q
              .from({ anchor: children.collection })
              .innerJoin({ result: projected }, ({ anchor, result }) =>
                eq(anchor.id, result.id),
              )
              .where(({ anchor }) => eq(anchor.parentGroup, parent.group))
      const selected =
        selection === `functional`
          ? correlated.fn.select((row) => {
              callbackInputs.push(row)
              return recordInput(row.result)
            })
          : correlated.select(({ result }) => result)
      return { id: parent.id, ...includeInEveryForm(selected) }
    }),
  )
  const failures: Array<Error> = []
  // Record every route/form checkpoint before reporting failures. A missing
  // first bucket cannot prevent the disjoint and shared routes from being read.
  const compare = (
    checkpoint: (typeof materializedInputGrammar.checkpoints)[number],
  ) => {
    for (const parent of modelParents) {
      const forms = live.get(parent.id)
      const expected = expectedMaterializedInputRows(
        parent,
        modelChildren,
        modelGrandchildren,
      )
      for (const form of materializationForms) {
        const state = `${checkpoint}/${form}/parent-${parent.id}`
        reach.reach(state)
        try {
          const actual = forms
            ? [...forms[form].values()]
                .map(({ id, parentGroup, grandchildren: nested }) => ({
                  id,
                  parentGroup,
                  grandchildren: Array.isArray(nested)
                    ? [...nested].sort((left, right) => left.id - right.id)
                    : nested,
                }))
                .sort((left, right) => left.id - right.id)
            : undefined
          oracleAssertion(`materialized input rows at ${state}`, () =>
            checkMaterializedInputRows(actual, expected, state),
          )
        } catch (cause) {
          failures.push(new Error(`${name}/${state}`, { cause }))
        }
      }
    }
    for (const row of callbackInputs) {
      try {
        expectNoPrivateSymbolsDeep(row, new Set())
      } catch (cause) {
        failures.push(new Error(`${name}/${checkpoint}/callback`, { cause }))
      }
    }
  }
  await runWithCleanup(live, [parents, children, grandchildren], async () => {
    // Construction above must succeed independently of this observation. At
    // the production preload boundary this legal plan owes a materialized
    // result, so a graph refusal is an observable contract violation too.
    let failure: unknown
    try {
      await live.preload()
    } catch (error) {
      failure = error
    }
    oracleAssertion(`materialized input preload`, () =>
      expect(failure, `a valid inline-input plan preloads`).toBeUndefined(),
    )
    compare(`initial`)
    modelParents[0] = { id: 1, group: 2 }
    parents.write(`update`, modelParents[0])
    compare(`parent-move`)
    modelChildren[0] = { id: 10, parentGroup: 2 }
    children.write(`update`, modelChildren[0])
    compare(`child-move`)
    modelGrandchildren[0] = { id: 100, childId: 10, label: `updated` }
    grandchildren.write(`update`, modelGrandchildren[0])
    compare(`grandchild-update`)
    const removed = modelGrandchildren.splice(1, 1)[0]!
    grandchildren.write(`delete`, removed)
    compare(`grandchild-empty`)
    const inserted = { id: 111, childId: 11, label: `readmitted` }
    modelGrandchildren.push(inserted)
    grandchildren.write(`insert`, inserted)
    compare(`grandchild-reactivation`)
    reach.assertReached()
    if (process.env.TANSTACK_DB_ORACLE_STATISTICS === `1`)
      console.log(
        `materialized-input reach ${name}: ${JSON.stringify([...reach.counts()])}`,
      )
    if (failures.length)
      throw new AggregateError(
        failures,
        `Materialized input lost parent routes`,
      )
  })
}

describe(`parent route after inherited inline input materialization`, () => {
  oracleProperty({
    id: `includes-context-transport.materialized-input`,
    law: {
      statement: materializedInputLaw,
      authority: `Route-context transport in packages/db/src/query/live/ARCHITECTURE.md (discovery, route identity, attachment before evaluation, and preservation across recursive and join boundaries), stated at the start of this owner.`,
      limits: `The enumerated boundary, selection, and input cells over synchronous eager-source writes; no async demand, callback publication count, ordering, or metadata attribution claim.`,
    },
    owns: [
      `src/collection/index.ts#createCollection`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
    ],
    histories: materializedInputCells,
    label: ({ boundary, selection, input }) =>
      `${boundary} / ${selection} / ${input}`,
    resolve: (cell) => ({ cell }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(materializedInputLaw, plan, observe, () =>
        runMaterializedInputCell(plan.cell),
      ),
    check: forwardAssertionJudgment,
  })
})

/**
 * An unmatched RIGHT/FULL joined QueryRef must not donate its source key to
 * the whole joined result. Contribution conservation owes one public child
 * per distinct projected contribution, including multiple matches on one side. Source key domains are independent:
 * a joined key may equal the key of a different, matched main row.
 *
 * This finite grammar crosses inner/left/right/full joins with plain and QueryRef inputs.
 * Three parents supply shared and disjoint routes. Initial collision, main
 * departure/reentry, and joined departure compare every public form against a
 * flat independent join. It judges rows and stable distinct membership, without
 * prescribing generated key serialization or callback timing.
 */
// The former case body, unchanged, for one join, reference, and key cell.
async function judgeOuterJoinKeyCell({
  join,
  mainRef,
  joinedRef,
  keys,
}: (typeof outerJoinKeyGrammar)[number]): Promise<void> {
  const cuts = [`initial`, `main-departed`, `main-returned`, `child-departed`]
  const reach = requiredIncludesObservations(
    `outer join independent source keys`,
    cuts.flatMap((cut) => materializationForms.map((form) => `${cut}/${form}`)),
  )
  reach.beginHistory()
  const parents = createGrammarCollection(`outer-key-parents`, [
    { id: 1, group: 1 },
    { id: 2, group: 2 },
    { id: 3, group: 1 },
  ])
  let modelMains: Array<OuterKeyRow> = [{ id: 10, link: 10, parentGroup: 1 }]
  let modelChildren: Array<OuterKeyRow> = [
    { id: 20, link: 10, parentGroup: 1 },
    { id: 21, link: 10, parentGroup: 1 },
    { id: 10, link: 30, parentGroup: 1 },
    { id: 30, link: 50, parentGroup: 2 },
  ]
  const mains = createControlledCollection(`outer-key-mains`, modelMains, {
    autoIndex: `eager`,
    getKey: (row) => (keys === `strings` ? String(row.id) : row.id),
  })
  const children = createControlledCollection(
    `outer-key-children`,
    modelChildren,
    {
      autoIndex: `eager`,
      getKey: (row) => (keys === `numbers` ? row.id : String(row.id)),
    },
  )
  const live = createLiveQueryCollection({
    query: (q) =>
      q.from({ parent: parents.collection }).select(({ parent }) => {
        const mainQuery = q
          .from({ main: mains.collection })
          .select(({ main }) => ({
            id: main.id,
            link: main.link,
            parentGroup: main.parentGroup,
          }))
        const joinedQuery = q
          .from({ child: children.collection })
          .select(({ child }) => ({
            id: child.id,
            link: child.link,
            parentGroup: child.parentGroup,
          }))
        // Runtime source kinds vary independently. This driver uses only their
        // shared ordinary fields; the native type owner checks inference.
        const base = q.from({
          main: (mainRef
            ? mainQuery
            : mains.collection) as unknown as typeof mains.collection,
        })
        const source = {
          child: (joinedRef
            ? joinedQuery
            : children.collection) as unknown as typeof children.collection,
        }
        const joined =
          join === `inner`
            ? base.innerJoin(source, ({ main, child }) =>
                eq(main.link, child.link),
              )
            : join === `left`
              ? base.leftJoin(source, ({ main, child }) =>
                  eq(main.link, child.link),
                )
              : join === `right`
                ? base.rightJoin(source, ({ main, child }) =>
                    eq(main.link, child.link),
                  )
                : base.fullJoin(source, ({ main, child }) =>
                    eq(main.link, child.link),
                  )
        // Full-join optionality is a conservative shared carrier for the
        // runtime grammar; the model still checks actual absence and values.
        const typedJoin = joined as ReturnType<
          typeof base.fullJoin<typeof source>
        >
        const selected = typedJoin
          .where(({ child }) => eq(child.parentGroup, parent.group))
          .select(({ main, child }) => ({ id: child.id, mainId: main.id }))
        return { id: parent.id, ...includeInEveryForm(selected) }
      }),
  })
  const compare = (cut: string) => {
    for (const parent of parents.collection.toArray) {
      const expected = expectedOuterJoinKeyRows(
        modelMains,
        modelChildren,
        parent.group,
        join,
      )
      const forms = live.get(parent.id)!
      const values = readEveryForm(forms, (rows) => [...rows])
      for (const form of materializationForms) {
        checkOuterJoinKeyRows(values[form], expected)
        reach.reach(`${cut}/${form}`)
      }
    }
  }
  await runWithCleanup(live, [parents, mains, children], async () => {
    await live.preload()
    compare(`initial`)
    const original = modelMains[0]!
    modelMains = []
    mains.write(`delete`, original)
    compare(`main-departed`)
    modelMains = [original]
    mains.write(`insert`, original)
    compare(`main-returned`)
    const removed = modelChildren.find(({ id }) => id === 10)!
    modelChildren = modelChildren.filter(({ id }) => id !== 10)
    children.write(`delete`, removed)
    compare(`child-departed`)
    reach.assertReached()
    if (process.env.TANSTACK_DB_ORACLE_STATISTICS === `1`)
      console.log(
        `outer-key reach ${JSON.stringify({ join, mainRef, joinedRef, keys })}`,
        Object.fromEntries(reach.counts()),
      )
  })
}

const outerJoinKeyLaw = `An unmatched RIGHT or FULL joined QueryRef does not donate its source key to the joined result: each distinct projected contribution keeps one public child across independent source keys.`

oracleProperty({
  id: `includes-context-transport.outer-join-keys`,
  law: {
    statement: outerJoinKeyLaw,
    authority: `Route-context transport in packages/db/src/query/live/ARCHITECTURE.md (discovery, route identity, attachment before evaluation, and preservation across recursive and join boundaries), stated at the start of this owner.`,
    limits: `The enumerated join, main/joined reference, and key-domain cells; rows and stable distinct membership only, without key serialization or callback timing.`,
  },
  owns: [
    `src/collection/index.ts#createCollection`,
    `src/query/live-query-collection.ts#createLiveQueryCollection`,
  ],
  histories: outerJoinKeyGrammar,
  label: (cell) =>
    `preserves outer-join child identities across independent source keys: ${JSON.stringify(cell)}`,
  resolve: (cell) => ({ ...cell }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(outerJoinKeyLaw, plan, observe, () =>
      judgeOuterJoinKeyCell(plan),
    ),
  check: forwardAssertionJudgment,
})

/**
 * UNION ALL combines branch result rows. When two branches project an include
 * at the same path, each row keeps the child relation from its own branch.
 * A structured outer projection can expose that relation under a new path.
 */
const unionIncludeOutputs = [
  `branch result`,
  `structured projection`,
  `routed include`,
  `source-form projection`,
] as const
const unionIncludeBranches = [
  `include on each branch`,
  `plain right branch`,
  `two left rows`,
] as const
type UnionIncludeHistory = {
  first: number
  output: (typeof unionIncludeOutputs)[number]
  branches: (typeof unionIncludeBranches)[number]
  reverseBranches: boolean
}
const unionIncludeLaw = `Each UNION ALL row keeps the include relation exported by its branch.`

oracleProperty({
  id: `includes-context-transport.union-branch-includes`,
  law: {
    statement: unionIncludeLaw,
    authority: `Live-query ARCHITECTURE.md, Identity, Route-context transport, and laws 8 and 9.`,
    limits: `Two union branches with eager sources and inline arrays at a shared path. It covers direct output, reprojection in both union forms, and an enclosing include, with a plain right-branch control and up to two parents on the left.`,
  },
  owns: [
    `src/query/compiler/index.ts#compileQueryInternal`,
    `src/query/compiler/index.ts#processFromClause`,
    `src/query/compiler/index.ts#processUnionAll`,
  ],
  histories: {
    arbitrary: fc.record({
      first: fc.integer({ min: 1, max: 100 }),
      output: fc.constantFrom(...unionIncludeOutputs),
      branches: fc.constantFrom(...unionIncludeBranches),
      reverseBranches: fc.boolean(),
    }),
    runs: 12,
    fixedSeeds: [2326],
    states: [...unionIncludeOutputs, ...unionIncludeBranches],
    constructed: unionIncludeOutputs.flatMap((output) =>
      [false, true].flatMap((reverseBranches) =>
        unionIncludeBranches.map((branches) => {
          const order = `${output}, ${reverseBranches ? `reversed` : `forward`} branches`
          return {
            name:
              branches === `include on each branch`
                ? order
                : `${order}, ${branches}`,
            enters: [output, branches],
            build: (history: UnionIncludeHistory) => ({
              ...history,
              output,
              reverseBranches,
              branches,
            }),
          }
        }),
      ),
    ),
  },
  resolve: (history) => history,
  model({ first, branches }) {
    const right = branches === `two left rows` ? 2 : 1
    const positions = Array.from({ length: right + 1 }, (_, index) => index)
    const rows = (firstChildParent: number) =>
      positions.map((parent) => ({
        id: first + parent,
        entries:
          parent === right && branches === `plain right branch`
            ? []
            : positions
                .filter(
                  (child) =>
                    (child === 0 ? firstChildParent : child) === parent,
                )
                .map((child) => first * 10 + child),
      }))
    return { preload: rows(0), updated: rows(right) }
  },
  async driver({ first, output, branches, reverseBranches }, observe) {
    const right = first + (branches === `two left rows` ? 2 : 1)
    const carrierId = first - 1
    const initial = Array.from({ length: right - first + 1 }, (_, index) => ({
      id: first + index,
    }))
    const parents = createCollection(
      localOnlyCollectionOptions({
        initialData: initial,
        getKey: ({ id }) => id,
      }),
    )
    const childSource = createCollection(
      localOnlyCollectionOptions({
        initialData: initial.map(({ id }, index) => ({
          id: first * 10 + index,
          parentId: id,
        })),
        getKey: ({ id }) => id,
      }),
    )
    const leftBranch = new Query()
      .from({ left: parents })
      .where(({ left }) => lt(left.id, right))
      .select(({ left }) => ({
        id: left.id,
        carrierId,
        children: toArray(
          new Query()
            .from({ child: childSource })
            .where(({ child }) => eq(child.parentId, left.id))
            .select(({ child }) => ({ id: child.id })),
        ),
      }))
    const rightBranch = new Query()
      .from({ right: parents })
      .where(({ right: row }) => eq(row.id, right))
      .select(({ right: row }) =>
        branches === `plain right branch`
          ? { ...row, id: row.id, carrierId, children: [] }
          : {
              id: row.id,
              carrierId,
              children: toArray(
                new Query()
                  .from({ child: childSource })
                  .where(({ child }) => eq(child.parentId, row.id))
                  .select(({ child }) => ({ id: child.id })),
              ),
            },
      )
    const union = new Query().unionAll(
      ...(reverseBranches
        ? [rightBranch, leftBranch]
        : [leftBranch, rightBranch]),
    )
    type BranchRow = { id: number; children?: Array<{ id: number }> }
    const observePage = async <Row extends object>(
      live: Pick<
        Collection<Row>,
        `preload` | `toArray` | `subscribeChanges` | `cleanup`
      >,
      branchRows: (row: Row) => Array<BranchRow>,
    ) => {
      const read = () =>
        live.toArray.flatMap(branchRows).map((row) => ({
          id: row.id,
          entries: row.children?.map((child) => child.id).sort((a, b) => a - b),
        }))
      try {
        await live.preload()
        observe(`preload`, read())
        const subscription = live.subscribeChanges(
          () => observe(`publication`, read()),
          { includeInitialState: false },
        )
        try {
          childSource.update(first * 10, (draft) => {
            draft.parentId = right
          })
          if (childSource.get(first * 10)?.parentId === right) {
            observe(`reach`, output)
            observe(`reach`, branches)
          }
          observe(`updated`, read())
        } finally {
          subscription.unsubscribe()
        }
      } finally {
        await live.cleanup()
      }
    }
    try {
      if (output === `routed include`) {
        const carriers = createCollection(
          localOnlyCollectionOptions({
            initialData: [{ id: carrierId }],
            getKey: ({ id }) => id,
          }),
        )
        try {
          await observePage(
            createLiveQueryCollection((q) =>
              q.from({ carrier: carriers }).select(({ carrier }) => ({
                id: carrier.id,
                entries: toArray(
                  q
                    .from({ branch: union })
                    .where(({ branch }) => eq(branch.carrierId, carrier.id))
                    .orderBy(({ branch }) => branch.id)
                    .select(({ branch }) => ({
                      id: branch.id,
                      children: branch.children,
                    })),
                ),
              })),
            ),
            (row) => row.entries,
          )
        } finally {
          await carriers.cleanup()
        }
      } else if (output === `source-form projection`)
        await observePage(
          createLiveQueryCollection((q) =>
            q
              .unionAll(
                reverseBranches
                  ? { right: rightBranch, left: leftBranch }
                  : { left: leftBranch, right: rightBranch },
              )
              .select(({ left, right: rightResult }) => ({
                id: coalesce(left.id, rightResult.id),
                leftChildren: left.children,
                rightChildren: rightResult.children,
              }))
              .orderBy(({ $selected }) => $selected.id),
          ),
          (row) => [
            {
              id: row.id,
              children: row.id === right ? row.rightChildren : row.leftChildren,
            },
          ],
        )
      else if (output === `structured projection`)
        await observePage(
          createLiveQueryCollection({
            query: union
              .orderBy(({ id }) => id)
              .select(({ id, children }) => ({
                id,
                detail: { entries: children },
              })),
          }),
          (row) => [{ id: row.id, children: row.detail.entries }],
        )
      else
        await observePage(
          createLiveQueryCollection({ query: union.orderBy(({ id }) => id) }),
          (row) => [row],
        )
    } catch (error) {
      observe(`query failure`, error instanceof Error ? error.message : error)
    } finally {
      await childSource.cleanup()
      await parents.cleanup()
    }
  },
  check(history, trace, expected) {
    const failure = trace.find((event) => event.checkpoint === `query failure`)
    if (failure)
      return violation(
        `query failure`,
        `A valid union must materialize and accept child updates.`,
        unionIncludeLaw,
        { actual: failure.value, expected: `successful materialization` },
      )
    if (
      ![history.output, history.branches].every((state) =>
        trace.some(
          (event) => event.checkpoint === `reach` && event.value === state,
        ),
      )
    )
      return violation(
        `source update`,
        `The child must move between branch roots.`,
        unionIncludeLaw,
      )
    for (const checkpoint of [`preload`, `publication`, `updated`] as const) {
      const actual = trace
        .filter((event) => event.checkpoint === checkpoint)
        .map((event) => event.value)
      const rows =
        checkpoint === `preload` ? expected.preload : expected.updated
      if (
        actual.length === 0 ||
        actual.some(
          (snapshot) => JSON.stringify(snapshot) !== JSON.stringify(rows),
        )
      )
        return violation(
          checkpoint,
          `A branch lost its own include rows.`,
          unionIncludeLaw,
          { actual, expected: rows },
        )
    }
    return pass
  },
  calibrations: unionIncludeOutputs.map((output) => ({
    name: `rejects missing ${output} history reach`,
    law: unionIncludeLaw,
    history: { constructed: `${output}, forward branches` },
    corrupt: (trace) => trace.filter((event) => event.checkpoint !== `reach`),
  })),
})

/** Reading a field in an outer projection uses the branch's authored value.
 * A fresh functional row can carry a nonenumerable field without attribution
 * or an include tag. The branch's enumerability does not change what its
 * outer consumer reads. */
type UnionFieldHistory = {
  first: number
  reverseBranches: boolean
  enumerable: boolean
  routed: boolean
}
const unionFieldState = ({
  enumerable,
  routed,
}: Pick<UnionFieldHistory, `enumerable` | `routed`>) =>
  `${routed ? `routed ` : ``}${enumerable ? `enumerable` : `nonenumerable`} field`
const unionFieldCases = [false, true].flatMap((routed) =>
  [true, false].map((enumerable) => ({ enumerable, routed })),
)
const unionFieldLaw = `An outer projection reads authored fields from each UNION ALL branch.`

oracleProperty({
  id: `includes-context-transport.union-branch-descriptors`,
  law: {
    statement: unionFieldLaw,
    authority: `Live-query ARCHITECTURE.md, Route-context transport and the authored value boundary.`,
    limits: `Two eager branches, one fresh functional row with an own data property, and a structured outer projection at the root or through a correlated inline include.`,
  },
  owns: [
    `src/query/compiler/index.ts#processUnionAll`,
    `src/query/compiler/route-metadata.ts#attachRouteMetadataToResult`,
  ],
  histories: {
    arbitrary: fc.record({
      first: fc.integer({ min: 1, max: 100 }),
      reverseBranches: fc.boolean(),
      enumerable: fc.boolean(),
      routed: fc.boolean(),
    }),
    runs: 10,
    fixedSeeds: [2326],
    states: unionFieldCases.map(unionFieldState),
    constructed: unionFieldCases.map((cell) => ({
      name: unionFieldState(cell),
      enters: [unionFieldState(cell)],
      build: (history: UnionFieldHistory) => ({ ...history, ...cell }),
    })),
  },
  resolve: (history) => history,
  model: ({ first }) => [
    { id: first, marker: first * 10 },
    { id: first + 1, marker: (first + 1) * 10 },
  ],
  async driver({ first, reverseBranches, enumerable, routed }, observe) {
    const source = createCollection(
      localOnlyCollectionOptions({
        initialData: [first, first + 1].map((id) => ({ id, marker: id * 10 })),
        getKey: ({ id }) => id,
      }),
    )
    const parent = routed
      ? createCollection(
          localOnlyCollectionOptions({
            initialData: [{ id: first }],
            getKey: ({ id }) => id,
          }),
        )
      : undefined
    let retire: (() => Promise<void>) | undefined
    await withOracleCleanup(async () => {
      const q = new Query()
      const ordinary = q
        .from({ left: source })
        .where(({ left }) => eq(left.id, first))
        .select(({ left }) => ({
          id: left.id,
          marker: left.marker,
          parentId: first,
        }))
      const functional = q
        .from({ right: source })
        .where(({ right }) => eq(right.id, first + 1))
        .fn.select(({ right }) => {
          const row = Object.defineProperty(
            { id: right.id, marker: right.marker, parentId: first },
            `marker`,
            { enumerable },
          )
          if (
            Object.getOwnPropertyDescriptor(row, `marker`)?.enumerable ===
            enumerable
          )
            observe(`reach`, unionFieldState({ enumerable, routed }))
          return row
        })
      const union = q.unionAll(
        ...(reverseBranches ? [functional, ordinary] : [ordinary, functional]),
      )
      if (parent) {
        const live = createLiveQueryCollection((builder) =>
          builder.from({ parent }).select(({ parent: row }) => ({
            id: row.id,
            children: toArray(
              q
                .from({ selected: union })
                .where(({ selected }) => eq(selected.parentId, row.id))
                .orderBy(({ selected }) => selected.id)
                .select(({ selected }) => ({
                  id: selected.id,
                  marker: selected.marker,
                })),
            ),
          })),
        )
        retire = () => live.cleanup()
        await live.preload()
        observe(
          `outer projection`,
          live.toArray.flatMap(({ children }) =>
            children.map(({ id, marker }) => ({ id, marker })),
          ),
        )
      } else {
        const live = createLiveQueryCollection(() =>
          union
            .orderBy(({ id }) => id)
            .select(({ id, marker }) => ({ id, marker })),
        )
        retire = () => live.cleanup()
        await live.preload()
        observe(
          `outer projection`,
          live.toArray.map(({ id, marker }) => ({ id, marker })),
        )
      }
    }, [
      async () => {
        await retire?.()
      },
      async () => {
        await parent?.cleanup()
      },
      () => source.cleanup(),
    ])
  },
  check(history, trace, expected) {
    const actual = trace.find(
      (event) => event.checkpoint === `outer projection`,
    )?.value
    const reached = trace.some(
      (event) =>
        event.checkpoint === `reach` &&
        event.value === unionFieldState(history),
    )
    return reached && JSON.stringify(actual) === JSON.stringify(expected)
      ? pass
      : violation(
          `outer projection`,
          `The authored branch field lost its value.`,
          unionFieldLaw,
          { actual, expected },
        )
  },
  calibrations: unionFieldCases.map(unionFieldState).map((state) => ({
    name: `rejects missing ${state} reach`,
    law: unionFieldLaw,
    history: { constructed: state },
    corrupt: (trace) => trace.filter((event) => event.checkpoint !== `reach`),
  })),
})

/**
 * The query's implicit collation comes from its first source. Give the two
 * source Collections opposite orders so either branch order distinguishes
 * that rule from using the last source or the default lexical order.
 */
const unionOrderForms = [
  `source union`,
  `result union`,
  `source union with empty first alias`,
  `result union with empty first alias`,
] as const
type UnionOrderForm = (typeof unionOrderForms)[number]
const unionOrderLaw = `Both union forms inherit their first source Collection's string collation.`
const unionOrderConstructions = unionOrderForms.flatMap((form) =>
  [false, true].flatMap((reverseBranches) =>
    Array.from({ length: 5 }, (_, index) => ({
      form,
      reverseBranches,
      name: `${form}, ${reverseBranches ? `custom first` : `lexical first`}${index === 0 ? `` : `/${index}`}`,
    })),
  ),
)

oracleProperty({
  id: `includes-context-transport.union-first-source`,
  law: {
    statement: unionOrderLaw,
    authority: `Live-query ARCHITECTURE.md, Ordered requests, continuation, and recovery.`,
    limits: `Two eager sources each provide one distinct string. The first source has an ordinary or empty alias. No order term has an explicit collation.`,
  },
  owns: [
    `src/query/compiler/index.ts#compileQueryInternal`,
    `src/query/compiler/index.ts#processFromClause`,
    `src/query/compiler/index.ts#processUnionAll`,
  ],
  histories: {
    arbitrary: fc.record({
      form: fc.constantFrom(...unionOrderForms),
      first: fc.integer({ min: 10, max: 98 }),
      reverseBranches: fc.boolean(),
      descending: fc.boolean(),
    }),
    runs: 8,
    fixedSeeds: [2326],
    states: unionOrderForms,
    constructed: unionOrderConstructions.map(
      ({ form, reverseBranches, name }) => ({
        name,
        enters: [form],
        build: (history: {
          form: UnionOrderForm
          first: number
          reverseBranches: boolean
          descending: boolean
        }) => ({ ...history, form, reverseBranches }),
      }),
    ),
  },
  resolve: (history) => history,
  model({ first, reverseBranches, descending }) {
    const ascending = [String(first), String(first + 1)]
    return {
      admission: `ready`,
      labels: reverseBranches === descending ? ascending : ascending.reverse(),
    }
  },
  async driver({ form, first, reverseBranches, descending }, observe) {
    const lexical = createCollection(
      localOnlyCollectionOptions({
        initialData: [{ id: first, label: String(first) }],
        getKey: ({ id }) => id,
        defaultStringCollation: { stringSort: `lexical` },
      }),
    )
    const custom = createCollection(
      localOnlyCollectionOptions({
        initialData: [{ id: first + 1, label: String(first + 1) }],
        getKey: ({ id }) => id,
        defaultStringCollation: {
          stringSort: `custom`,
          compare: (left, right) => Number(right) - Number(left),
        },
      }),
    )
    const direction = descending ? `desc` : `asc`
    const firstSource = reverseBranches ? custom : lexical
    const secondSource = reverseBranches ? lexical : custom
    const construct = () => {
      if (form === `source union`)
        return createLiveQueryCollection((q) =>
          q
            .unionAll(
              reverseBranches ? { custom, lexical } : { lexical, custom },
            )
            .select(({ lexical, custom }) => ({
              label: coalesce(lexical.label, custom.label),
            }))
            .orderBy(({ $selected }) => $selected.label, direction),
        )
      if (form === `source union with empty first alias`)
        return createLiveQueryCollection((q) =>
          q
            .unionAll({ '': firstSource, other: secondSource })
            .select((scope) => ({
              label: coalesce(scope[``].label, scope.other.label),
            }))
            .orderBy(({ $selected }) => $selected.label, direction),
        )
      if (form === `result union with empty first alias`)
        return createLiveQueryCollection((q) => {
          const firstBranch = q
            .from({ '': firstSource })
            .select((scope) => ({ label: scope[``].label }))
          const secondBranch = q
            .from({ other: secondSource })
            .select(({ other }) => ({ label: other.label }))
          return q
            .unionAll(firstBranch, secondBranch)
            .orderBy(({ label }) => label, direction)
        })
      return createLiveQueryCollection((q) => {
        const left = q
          .from({ lexical })
          .select(({ lexical }) => ({ label: lexical.label }))
        const right = q
          .from({ custom })
          .select(({ custom }) => ({ label: custom.label }))
        return q
          .unionAll(...(reverseBranches ? [right, left] : [left, right]))
          .orderBy(({ label }) => label, direction)
      })
    }
    let retire: (() => Promise<void>) | undefined
    await withOracleCleanup(async () => {
      let live: ReturnType<typeof construct>
      // Valid union construction and preload precede the ordering promise.
      // Keep setup and cleanup errors outside this public admission cut.
      try {
        live = construct()
        retire = () => live.cleanup()
        await live.preload()
      } catch (error) {
        observe(`admission`, {
          error: error instanceof Error ? error.message : String(error),
        })
        return
      }
      observe(`admission`, `ready`)
      const labels = live.toArray.map(({ label }) => label)
      if (lexical.has(first) && custom.has(first + 1)) observe(`reach`, form)
      observe(`ordered labels`, labels)
    }, [
      async () => {
        await retire?.()
      },
      () => custom.cleanup(),
      () => lexical.cleanup(),
    ])
  },
  check({ form }, trace, expected) {
    const admission = trace.find(
      ({ checkpoint }) => checkpoint === `admission`,
    )?.value
    if (admission !== expected.admission)
      return violation(
        `union admission`,
        `A valid union did not reach the public ordered result.`,
        unionOrderLaw,
        { actual: admission, expected: expected.admission },
      )
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `ordered labels`,
    )?.value
    return trace.some(
      ({ checkpoint, value }) => checkpoint === `reach` && value === form,
    ) && JSON.stringify(actual) === JSON.stringify(expected.labels)
      ? pass
      : violation(
          `ordered labels`,
          `The union used a different string order.`,
          unionOrderLaw,
          { actual, expected: expected.labels },
        )
  },
  calibrations: unionOrderConstructions.map(({ name }) => ({
    name: `rejects missing ${name} source reach`,
    law: unionOrderLaw,
    history: { constructed: name },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/**
 * The branch's custom order uses a full-source fallback. That acquisition
 * still receives the branch's source predicate before it applies rows.
 */
const unionProviderLaw = `A full-source fallback in a result union retains each branch's source predicate.`
const unionProviderState = `both ordered branch providers loaded`

oracleProperty({
  id: `includes-context-transport.union-provider-predicates`,
  law: {
    statement: unionProviderLaw,
    authority: `Live-query ARCHITECTURE.md, Ordered requests, continuation, and recovery, custom string comparison.`,
    limits: `Two controlled on-demand sources with disjoint equality predicates and custom-order top-K branches.`,
  },
  owns: [`src/query/compiler/index.ts#processUnionAll`],
  histories: {
    arbitrary: fc.record({
      group: fc.integer({ min: 1, max: 50 }),
      reverseBranches: fc.boolean(),
    }),
    runs: 8,
    fixedSeeds: [2326],
    states: [unionProviderState],
    constructed: [
      {
        name: unionProviderState,
        enters: [unionProviderState],
        build: (history: { group: number; reverseBranches: boolean }) => ({
          ...history,
        }),
      },
    ],
  },
  resolve: (history) => history,
  model: ({ group }) => ({
    requests: [
      { selected: [group], unbounded: true },
      { selected: [group + 2], unbounded: true },
    ],
    rows: [group, group + 2],
  }),
  async driver({ group, reverseBranches }, observe) {
    const requests = new Map<
      number,
      Array<{ selected: Array<number>; unbounded: boolean }>
    >()
    const provider = (selectedGroup: number) => {
      const rows = [selectedGroup, selectedGroup + 1].map((id) => ({
        id,
        group: id,
        label: String(id),
      }))
      type Row = (typeof rows)[number]
      const collection = createCollection<Row, number>({
        getKey: (row) => row.id,
        syncMode: `on-demand`,
        defaultStringCollation: {
          stringSort: `custom`,
          compare: (a, b) => Number(b) - Number(a),
        },
        sync: {
          sync(operations) {
            operations.markReady()
            return {
              loadSubset({ where, orderBy, limit, offset, cursor }) {
                const selected = rows.filter(
                  (row) =>
                    !where || evaluateReferenceExpression(where, row) === true,
                )
                const calls = requests.get(selectedGroup) ?? []
                calls.push({
                  selected: selected.map(({ id }) => id),
                  unbounded:
                    !orderBy &&
                    limit === undefined &&
                    offset === undefined &&
                    cursor === undefined,
                })
                requests.set(selectedGroup, calls)
                operations.begin()
                for (const value of selected)
                  operations.write({
                    type: collection.has(value.id) ? `update` : `insert`,
                    value,
                  })
                return operations.commit()
              },
            }
          },
        },
      })
      return collection
    }
    const left = provider(group)
    const right = provider(group + 2)
    const live = createLiveQueryCollection((q) => {
      const a = q
        .from({ left })
        .where(({ left }) => eq(left.group, group))
        .orderBy(({ left }) => left.label)
        .limit(1)
        .select(({ left }) => ({ id: left.id }))
      const b = q
        .from({ right })
        .where(({ right }) => eq(right.group, group + 2))
        .orderBy(({ right }) => right.label)
        .limit(1)
        .select(({ right }) => ({ id: right.id }))
      return q.unionAll(...(reverseBranches ? [b, a] : [a, b]))
    })
    try {
      await live.preload()
      if (requests.has(group) && requests.has(group + 2))
        observe(`reach`, unionProviderState)
      observe(`applied provider rows`, {
        requests: [...requests.entries()]
          .sort(([a], [b]) => a - b)
          .flatMap(([, calls]) => calls),
        rows: live.toArray.map(({ id }) => id).sort((a, b) => a - b),
      })
    } finally {
      await live.cleanup()
      await right.cleanup()
      await left.cleanup()
    }
  },
  check(_history, trace, expected) {
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `applied provider rows`,
    )?.value
    return trace.some(
      ({ checkpoint, value }) =>
        checkpoint === `reach` && value === unionProviderState,
    ) && JSON.stringify(actual) === JSON.stringify(expected)
      ? pass
      : violation(
          `applied provider rows`,
          `A branch received different source demand.`,
          unionProviderLaw,
          { actual, expected },
        )
  },
  calibrations: [
    {
      name: `rejects a missing branch provider`,
      law: unionProviderLaw,
      history: { constructed: unionProviderState },
      corrupt: (trace) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    },
  ],
})
