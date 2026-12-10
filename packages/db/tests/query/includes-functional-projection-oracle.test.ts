import { fc } from '@fast-check/vitest'
import { describe, expect } from 'vitest'
import {
  createLiveQueryCollection,
  eq,
  include,
  materialize,
  toArray,
} from '../../src/query/index.js'
import { differs, oracleProperty, pass, violation } from '../oracle-config.js'
import { FnSelectWithGroupByError } from '../../src/errors.js'
import errorSites from '../fixtures/error-site-messages.json'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
  rejectAt,
} from '../oracle-assertion-adapter.js'
import { registerEffectConservationOracles } from './includes-effect-conservation-oracle.js'
import {
  registerIgnoredPayloadIncludeOracle,
  registerIgnoredPayloadOracle,
} from './functional-ignored-payload-oracle.js'
import { registerSharedAuthoredUnionInputOracle } from './shared-authored-union-input-oracle.js'
import { registerProjectionConservationOracles } from './includes-projection-conservation-oracle.js'
import { createControlledCollection } from './includes-oracle-helpers.js'
import { registerTypedAncestorInputOracle } from './includes-ancestor-input-oracle.js'
import {
  Projection,
  boundaries,
  cells,
  cleanupAfterOracle,
  collectionInputError,
  initialStates,
  noPrimaryFailure,
  operatorCells,
  orderedPairCells,
  publicRows,
  readChildren,
  rejectsCollectionInput,
  renamedCells,
  selectedRows,
} from './includes-functional-projection-support.js'
import type { Collection } from '../../src/collection/index.js'
import type { Observation } from '../oracle-config.js'
import type {
  Child,
  ChildView,
  Input,
  Phase,
} from './includes-functional-projection-support.js'

/**
 * # What may cross a functional projection boundary?
 *
 * Expression projections stay inside the query graph. Functional projections
 * run user JavaScript. Inline arrays and materialized values can enter that
 * callback as snapshots. A Collection-valued include is a live handle, so the
 * callback cannot turn reads from it into query dependencies. The builder
 * rejects that ambiguous input instead of returning a stale derived scalar.
 *
 * This oracle states five laws:
 *
 * 1. Query references, recursive references, and unions preserve each supported
 *    include form and its public row shape.
 * 2. Functional callbacks receive complete values from the current graph step.
 * 3. Published Collection facades stay live, but reads from them do not become
 *    hidden scalar dependencies.
 * 4. A failed projection publishes no partial facade state or events.
 * 5. Cleanup fences the old graph from a later preload and its publications.
 *
 * The model is a set of small truth Maps and direct JavaScript projections.
 * Declared products cross boundary, form, output, initial state, consumer,
 * operator, and rename choices. Negative cells prove that unsupported
 * Collection inputs fail before user code runs. Callback-time captures prevent
 * a later live reference from making an incomplete callback look correct.
 *
 * This suite owns functional projection compatibility. The route-context suite
 * owns hidden metadata transport. The Collection suite owns facade lifecycle.
 * The authority is the functional-projection contract in
 * `packages/db/src/query/live/ARCHITECTURE.md`. These finite cells use
 * controlled source Collections and do not claim arbitrary callback bodies,
 * provider timing, or every recursive query shape.
 */

// The public rows of the children that a route group owns, predicted from the
// source truth. A route move changes which group a parent reads, so the
// prediction follows the group that the caller passes.
function expectedGroupChildren(
  truth: ReadonlyMap<number, Child>,
  group: number,
): Array<Child> {
  return publicRows(
    [...truth.values()].filter((child) => child.parentGroup === group),
  )
}

// The projected rows that an operator must publish for these parent scores.
// The operator decides the output: distinct keeps one row per score, and
// selected-order keeps the highest score.
function expectedOperatorRows(
  expectedScores: ReadonlyMap<number, number>,
  operator: (typeof operatorCells)[number][`operator`],
): Array<{ id: number; score: number }> {
  let expected = [...expectedScores].map(([id, score]) => ({ id, score }))
  if (operator === `distinct`)
    expected = [...new Set(expected.map((row) => row.score))].map((score) => ({
      id: 0,
      score,
    }))
  if (operator === `selected-order`)
    expected = expected
      .sort((left, right) => right.score - left.score || left.id - right.id)
      .slice(0, 1)
  return expected
}

// Each judge drives one cell through the public API and compares it with the
// truth Maps above.
const operatorLaw = `A downstream custom-key, selected-order, or distinct operator consumes the functional callback's projected value, whether or not the callback reads its include input.`

// A history admitted by the functional projection contract must finish both
// public admission steps. Count a failure at its own step before judging rows.
async function admitValidQuery<T>(
  checkpoint: `query construction` | `preload`,
  receive: () => T | Promise<T>,
  cleanup: ReadonlyArray<() => void | Promise<void>> = [],
): Promise<T> {
  try {
    return await receive()
  } catch (cause) {
    const failure = new Error(
      `A valid functional projection failed to ${checkpoint === `preload` ? `preload` : `compile`}.`,
      { cause },
    )
    await cleanupAfterOracle(failure, cleanup)
    return rejectAt(checkpoint, failure)
  }
}

async function judgeOperatorCell({
  form,
  operator,
  readsInclude,
}: (typeof operatorCells)[number]): Promise<void> {
  const parents = createControlledCollection(`operator-parent`, [
    { id: 1, group: 1, base: 3 },
    { id: 2, group: 2, base: 5 },
  ])
  const children = createControlledCollection(`operator-child`, [
    { id: 10, parentGroup: 1, value: 3 },
    { id: 20, parentGroup: 2, value: 5 },
  ])
  // This model stores the scalar computed on a parent projection. A live
  // Collection handle does not make its scalar reads child dependencies.
  const expectedScores = new Map([
    [1, 3],
    [2, 5],
  ])
  const observed: Array<ChildView> = []
  const buildQuery = () =>
    createLiveQueryCollection({
      query: (q) => {
        const source = q
          .from({ parent: parents.collection })
          .select(({ parent }) => {
            const childRows = q
              .from({ child: children.collection })
              .where(({ child }) => eq(child.parentGroup, parent.group))
            return {
              id: parent.id,
              base: parent.base,
              children:
                form === `collection`
                  ? include(childRows)
                  : form === `array`
                    ? toArray(childRows)
                    : materialize(childRows),
            }
          })
        const projected = q.from({ row: source }).fn.select(({ row }) => {
          const view = readsInclude
            ? readChildren(row.children, form)
            : undefined
          if (view) observed.push({ ...view, rows: selectedRows(view.rows) })
          return {
            id: operator === `distinct` ? 0 : row.id,
            score: view
              ? view.rows.reduce((sum, child) => sum + child.value, 0)
              : row.base,
          }
        })
        if (operator === `distinct`) return projected.distinct()
        if (operator === `selected-order`)
          return projected
            .orderBy(({ $selected }) => $selected.score, `desc`)
            .orderBy(({ $selected }) => $selected.id)
            .limit(1)
        return projected
      },
      getKey:
        operator === `custom-key` ? (row) => `result:${row.id}` : undefined,
    })
  if (rejectsCollectionInput(form, true)) {
    let primaryFailure: unknown = noPrimaryFailure
    try {
      oracleAssertion(
        `functional projection judgeOperatorCell comparison at 197`,
        () => expect(buildQuery).toThrow(collectionInputError),
      )
      oracleAssertion(
        `functional projection judgeOperatorCell comparison at 198`,
        () => expect(observed).toEqual([]),
      )
    } catch (error) {
      primaryFailure = error
      throw error
    } finally {
      await cleanupAfterOracle(primaryFailure, [
        () => parents.collection.cleanup(),
        () => children.collection.cleanup(),
      ])
    }
    return
  }
  const live = await admitValidQuery(`query construction`, buildQuery, [
    () => parents.collection.cleanup(),
    () => children.collection.cleanup(),
  ])
  const check = () => {
    const expected = expectedOperatorRows(expectedScores, operator)
    const sort = (rows: Array<{ id: number; score: number }>) =>
      rows.sort((left, right) => left.id - right.id || left.score - right.score)
    oracleAssertion(
      `functional projection judgeOperatorCell comparison at 218`,
      () =>
        expect(
          sort(live.toArray.map(({ id, score }) => ({ id, score }))),
        ).toEqual(sort(expected)),
    )
    if (operator === `custom-key`)
      oracleAssertion(
        `functional projection judgeOperatorCell comparison at 222`,
        () =>
          expect([...live.keys()].sort()).toEqual(
            expected.map((row) => `result:${row.id}`).sort(),
          ),
      )
    for (const view of observed) {
      oracleAssertion(
        `functional projection judgeOperatorCell comparison at 226`,
        () => expect(view.valid, `operator callback input form`).toBe(true),
      )
      if (form === `collection`)
        oracleAssertion(
          `functional projection judgeOperatorCell comparison at 228`,
          () =>
            expect(view.ready, `operator callback input readiness`).toBe(true),
        )
    }
    observed.length = 0
  }
  let primaryFailure: unknown = noPrimaryFailure
  try {
    await admitValidQuery(`preload`, () => live.preload())
    check()
    if (readsInclude && form !== `collection`) expectedScores.set(1, 7)
    children.write(`update`, { id: 10, parentGroup: 1, value: 7 })
    check()
    expectedScores.set(1, 5)
    parents.write(`update`, { id: 1, group: 2, base: 5 })
    check()
    expectedScores.delete(1)
    parents.write(`delete`, { id: 1, group: 2, base: 5 })
    check()
  } catch (error) {
    primaryFailure = error
    throw error
  } finally {
    await cleanupAfterOracle(primaryFailure, [
      () => live.cleanup(),
      () => parents.collection.cleanup(),
      () => children.collection.cleanup(),
    ])
  }
}

const renamedLaw = `A functional or expression projection materializes its include inputs before it renames them, and a sibling include keeps its own value.`

async function judgeRenamedCell({
  form,
  consumer,
  projection,
  withSibling,
}: (typeof renamedCells)[number]): Promise<void> {
  const parents = createControlledCollection(`renamed-parent`, [
    { id: 1, group: 1, siblingGroup: 2 },
  ])
  const initial: Array<Child> = [
    { id: 10, parentGroup: 1, value: 3 },
    { id: 20, parentGroup: 2, value: 5 },
  ]
  const children = createControlledCollection(`renamed-child`, initial)
  const truth = new Map(initial.map((row) => [row.id, row]))
  let group = 1
  let phase: Phase = `initial`
  const calls: Array<{
    phase: Phase
    stage: `projection` | `consumer`
    primary: ChildView
    sibling?: ChildView
  }> = []
  const inspect = (
    stage: `projection` | `consumer`,
    primary: unknown,
    sibling: unknown,
  ) => {
    const view = readChildren(primary, form)
    const second = withSibling ? readChildren(sibling, form) : undefined
    calls.push({
      phase,
      stage,
      primary: { ...view, rows: selectedRows(view.rows) },
      sibling: second && { ...second, rows: selectedRows(second.rows) },
    })
    return (
      view.rows.reduce((sum, row) => sum + row.value, 0) +
      (second?.rows.reduce((sum, row) => sum + row.value, 0) ?? 0)
    )
  }
  const buildQuery = () =>
    createLiveQueryCollection((q) => {
      const source = q
        .from({ parent: parents.collection })
        .select(({ parent }) => {
          const primary = q
            .from({ child: children.collection })
            .where(({ child }) => eq(child.parentGroup, parent.group))
          const sibling = q
            .from({ other: children.collection })
            .where(({ other }) => eq(other.parentGroup, parent.siblingGroup))
          return {
            id: parent.id,
            children:
              form === `collection`
                ? include(primary)
                : form === `array`
                  ? toArray(primary)
                  : materialize(primary),
            ...(withSibling
              ? {
                  sibling:
                    form === `collection`
                      ? include(sibling)
                      : form === `array`
                        ? toArray(sibling)
                        : materialize(sibling),
                }
              : {}),
          }
        })
      const input = q.from({ row: source })
      const projected =
        projection === `expression`
          ? input.select(({ row }) => ({
              id: row.id,
              renamed: { primary: row.children, sibling: row.sibling },
              total: 0,
            }))
          : input.fn.select(({ row }) => ({
              id: row.id,
              renamed: { primary: row.children, sibling: row.sibling },
              total: inspect(`projection`, row.children, row.sibling),
            }))
      const outer = q.from({ result: projected })
      return consumer === `expression`
        ? outer.select(({ result }) => ({ value: result }))
        : outer.fn.select(({ result }) => ({
            value: {
              id: result.id,
              renamed: result.renamed,
              total: inspect(
                `consumer`,
                result.renamed.primary,
                result.renamed.sibling,
              ),
            },
          }))
    })
  if (
    rejectsCollectionInput(
      form,
      projection === `functional`,
      consumer === `functional`,
    )
  ) {
    let primaryFailure: unknown = noPrimaryFailure
    try {
      oracleAssertion(
        `functional projection judgeRenamedCell comparison at 368`,
        () => expect(buildQuery).toThrow(collectionInputError),
      )
      oracleAssertion(
        `functional projection judgeRenamedCell comparison at 369`,
        () => expect(calls).toEqual([]),
      )
    } catch (error) {
      primaryFailure = error
      throw error
    } finally {
      await cleanupAfterOracle(primaryFailure, [
        () => parents.collection.cleanup(),
        () => children.collection.cleanup(),
      ])
    }
    return
  }
  const live = await admitValidQuery(`query construction`, buildQuery, [
    () => parents.collection.cleanup(),
    () => children.collection.cleanup(),
  ])
  const check = () => {
    const row = live.toArray[0]?.value
    oracleAssertion(
      `functional projection judgeRenamedCell comparison at 387`,
      () => expect(live.toArray, `${phase}: row count`).toHaveLength(1),
    )
    oracleAssertion(
      `functional projection judgeRenamedCell comparison at 388`,
      () => expect(row?.id, `${phase}: public id`).toBe(1),
    )
    const expectedPrimary = expectedGroupChildren(truth, group)
    const expectedSibling = withSibling ? expectedGroupChildren(truth, 2) : []
    for (const [value, expected] of [
      [row?.renamed.primary, expectedPrimary],
      ...(withSibling
        ? [[row?.renamed.sibling, expectedSibling] as const]
        : []),
    ] as const) {
      const view = readChildren(value, form)
      oracleAssertion(
        `functional projection judgeRenamedCell comparison at 398`,
        () => expect(view.valid, `${phase}: renamed public form`).toBe(true),
      )
      oracleAssertion(
        `functional projection judgeRenamedCell comparison at 399`,
        () =>
          expect(
            publicRows(view.rows),
            `${phase}: renamed public rows`,
          ).toEqual(expected),
      )
      if (form === `collection`)
        oracleAssertion(
          `functional projection judgeRenamedCell comparison at 403`,
          () =>
            expect(view.ready, `${phase}: renamed public readiness`).toBe(true),
        )
    }
    if (row)
      oracleAssertion(
        `functional projection judgeRenamedCell comparison at 406`,
        () =>
          expect(
            `children` in row || `row` in row,
            `${phase}: input paths do not leak`,
          ).toBe(false),
      )
    if (
      form !== `collection` ||
      phase === `initial` ||
      phase === `route-move`
    ) {
      if (projection === `functional` || consumer === `functional`)
        oracleAssertion(
          `functional projection judgeRenamedCell comparison at 418`,
          () =>
            expect(row?.total, `${phase}: derived total`).toBe(
              [...expectedPrimary, ...expectedSibling].reduce(
                (sum, child) => sum + child.value,
                0,
              ),
            ),
        )
      for (const stage of [
        ...(projection === `functional` ? [`projection` as const] : []),
        ...(consumer === `functional` ? [`consumer` as const] : []),
      ]) {
        oracleAssertion(
          `functional projection judgeRenamedCell comparison at 430`,
          () =>
            expect(
              calls.filter(
                (call) => call.phase === phase && call.stage === stage,
              ).length,
              `${phase}: ${stage} callback reach`,
            ).toBeGreaterThan(0),
        )
      }
    }
    for (const call of calls.filter((item) => item.phase === phase)) {
      for (const view of [
        call.primary,
        ...(call.sibling ? [call.sibling] : []),
      ]) {
        oracleAssertion(
          `functional projection judgeRenamedCell comparison at 444`,
          () => expect(view.valid, `${phase}: callback input form`).toBe(true),
        )
        if (form === `collection`)
          oracleAssertion(
            `functional projection judgeRenamedCell comparison at 446`,
            () =>
              expect(view.ready, `${phase}: callback input readiness`).toBe(
                true,
              ),
          )
      }
    }
  }
  let primaryFailure: unknown = noPrimaryFailure
  try {
    await admitValidQuery(`preload`, () => live.preload())
    check()
    phase = `child-update`
    const changed = { id: 10, parentGroup: 1, value: 7 }
    truth.set(10, changed)
    children.write(`update`, changed)
    check()
    if (withSibling) {
      phase = `sibling-update`
      const sibling = { id: 20, parentGroup: 2, value: 11 }
      truth.set(20, sibling)
      children.write(`update`, sibling)
      check()
    }
    phase = `route-move`
    group = 2
    parents.write(`update`, { id: 1, group, siblingGroup: 2 })
    check()
  } catch (error) {
    primaryFailure = error
    throw error
  } finally {
    await cleanupAfterOracle(primaryFailure, [
      () => live.cleanup(),
      () => parents.collection.cleanup(),
      () => children.collection.cleanup(),
    ])
  }
}

const boundaryLaw = `Query references, recursive references, and unions preserve each supported include form and its public row shape; functional callbacks receive complete values from the current graph step, and Collection inputs are rejected before user code runs.`

type BoundaryCell = (typeof cells | typeof orderedPairCells)[number]

// Both campaigns construct the same public query shape. Each supplies its own
// callback so the diagnosis records entry without reading an invalid input.
function buildBoundaryQuery(
  {
    boundary,
    form,
    output,
  }: Pick<BoundaryCell, `boundary` | `form` | `output`>,
  parents: Collection<{ id: number; group: number }>,
  children: Collection<Child>,
  absent: Collection<{ id: number }>,
  project: (row: Input) => Projection | (Input & { total: number }),
) {
  return createLiveQueryCollection((q) => {
    const included = q.from({ parent: parents }).select(({ parent }) => {
      const childRows = q
        .from({ child: children })
        .where(({ child }) => eq(child.parentGroup, parent.group))
        .orderBy(({ child }) => child.id)
        .select(({ child }) => ({
          id: child.id,
          parentGroup: child.parentGroup,
          value: child.value,
        }))
      return {
        id: parent.id,
        kind: `included`,
        total: 0,
        children:
          form === `collection`
            ? include(childRows)
            : form === `array`
              ? toArray(childRows)
              : materialize(childRows),
      }
    })
    if (boundary === `union`) {
      const withoutInclude = q.from({ other: absent }).select(({ other }) => ({
        id: other.id,
        kind: `absent`,
        total: 0,
      }))
      const union = q.unionAll(included, withoutInclude)
      return output === `expression` ? union : union.fn.select(project)
    }
    if (boundary === `recursive-query-ref`) {
      const intermediate = q
        .from({ inner: included })
        .select(({ inner }) => inner)
      const outer = q.from({ row: intermediate })
      return output === `expression`
        ? outer.select(({ row }) => row)
        : outer.fn.select(({ row }) => project(row))
    }
    const outer = q.from({ row: included })
    return output === `expression`
      ? outer.select(({ row }) => row)
      : outer.fn.select(({ row }) => project(row))
  })
}

async function judgeBoundaryCell({
  boundary,
  form,
  output,
  initial,
}: BoundaryCell): Promise<void> {
  const parents = createControlledCollection(`projection-parents`, [
    { id: 1, group: 1 },
  ])
  const absent = createControlledCollection(`projection-absent`, [{ id: 2 }])
  const initialChildren: Array<Child> = [
    ...(initial !== `empty` ? [{ id: 10, parentGroup: 1, value: 3 }] : []),
    { id: 20, parentGroup: 2, value: 5 },
    ...(initial === `ordered-pair`
      ? [
          { id: 5, parentGroup: 1, value: 9 },
          { id: 15, parentGroup: 2, value: 11 },
        ]
      : []),
  ]
  const children = createControlledCollection(
    `projection-children`,
    initialChildren,
  )
  const truth = new Map(initialChildren.map((row) => [row.id, row]))
  let group = 1
  let phase: Phase = `initial`
  const calls: Array<{
    phase: Phase
    kind: string
    child: unknown
    view: ChildView
  }> = []
  const project = (row: Input) => {
    const child = row.children
    const view = readChildren(child, form)
    // Capture readiness and contents NOW, not through a reference read after preload.
    calls.push({
      phase,
      kind: row.kind,
      child,
      view: { ...view, rows: selectedRows(view.rows) },
    })
    const total = view.rows.reduce((sum, item) => sum + item.value, 0)
    return output === `opaque-root`
      ? new Projection(row.id, row.kind, child, total)
      : { id: row.id, kind: row.kind, children: child, total }
  }
  const buildQuery = () =>
    buildBoundaryQuery(
      { boundary, form, output },
      parents.collection,
      children.collection,
      absent.collection,
      project,
    )
  if (rejectsCollectionInput(form, output !== `expression`)) {
    let primaryFailure: unknown = noPrimaryFailure
    try {
      expect(buildQuery).toThrow(collectionInputError)
      expect(calls).toEqual([])
    } catch (error) {
      primaryFailure = error
      throw error
    } finally {
      await cleanupAfterOracle(primaryFailure, [
        () => parents.collection.cleanup(),
        () => children.collection.cleanup(),
        () => absent.collection.cleanup(),
      ])
    }
    return
  }
  const live = await admitValidQuery(`query construction`, buildQuery, [
    () => parents.collection.cleanup(),
    () => children.collection.cleanup(),
    () => absent.collection.cleanup(),
  ])
  let facade: unknown
  const check = () => {
    expect
      .soft(
        live.toArray
          .map(({ id, kind }) => ({ id, kind }))
          .sort((left, right) => left.id - right.id),
        `${phase}: complete public roots`,
      )
      .toEqual([
        { id: 1, kind: `included` },
        ...(boundary === `union` ? [{ id: 2, kind: `absent` }] : []),
      ])
    const row: (Input & { total: number }) | undefined = live.toArray.find(
      (item) => item.kind === `included`,
    )
    expect.soft(row, `${phase}: included public row`).toBeDefined()
    if (!row) return
    const expected = expectedGroupChildren(truth, group)
    const view = readChildren(row.children, form)
    expect.soft(view.valid, `${phase}: public include form`).toBe(true)
    expect
      .soft(selectedRows(view.rows), `${phase}: public children`)
      .toEqual(expected)
    if (form === `collection`) {
      expect.soft(view.ready, `${phase}: public facade ready`).toBe(true)
      if (phase === `initial`) facade = row.children
      else if (phase === `child-update`)
        expect.soft(row.children, `child-only facade identity`).toBe(facade)
      else
        expect.soft(row.children, `route move replaces facade`).not.toBe(facade)
    }
    // A Collection is a live handle, not a dependency-tracked scalar read.
    // Assert derived scalars when the parent projection runs, not on child-only
    // changes to a retained facade. Inline values do drive parent recomputation.
    if (
      output !== `expression` &&
      (form !== `collection` || phase !== `child-update`)
    ) {
      expect
        .soft(row.total, `${phase}: derived scalar`)
        .toBe(expected.reduce((sum, item) => sum + item.value, 0))
    }
    if (boundary === `union`) {
      const other: (Input & { total?: number }) | undefined = live.toArray.find(
        (item) => item.kind === `absent`,
      )
      expect.soft(other, `${phase}: absent branch survives`).toBeDefined()
      expect
        .soft(other?.children, `${phase}: absent branch value`)
        .toBeUndefined()
      expect.soft(other?.total, `${phase}: absent branch total`).toBe(0)
    }
    const current = calls.filter(
      (call) => call.phase === phase && call.kind === `included`,
    )
    if (
      output !== `expression` &&
      (form !== `collection` || phase !== `child-update`)
    )
      expect.soft(current.length, `${phase}: callback reach`).toBeGreaterThan(0)
    for (const call of current) {
      expect.soft(call.view.valid, `${phase}: callback include form`).toBe(true)
      if (form === `collection`)
        expect
          .soft(call.view.ready, `${phase}: callback facade ready`)
          .toBe(true)
    }
    const absentCalls = calls.filter(
      (item) => item.phase === phase && item.kind === `absent`,
    )
    if (boundary === `union` && output !== `expression` && phase === `initial`)
      expect
        .soft(absentCalls.length, `initial: absent callback reach`)
        .toBeGreaterThan(0)
    for (const call of absentCalls) {
      expect
        .soft(call.child, `${phase}: valid callback absence`)
        .toBeUndefined()
    }
  }
  let primaryFailure: unknown = noPrimaryFailure
  try {
    await admitValidQuery(`preload`, () => live.preload())
    check()
    phase = `child-update`
    const changed = { id: 10, parentGroup: 1, value: 7 }
    truth.set(10, changed)
    children.write(initial === `empty` ? `insert` : `update`, changed)
    check()
    phase = `route-move`
    group = 2
    parents.write(`update`, { id: 1, group })
    check()
  } catch (error) {
    primaryFailure = error
    throw error
  } finally {
    await cleanupAfterOracle(primaryFailure, [
      () => live.cleanup(),
      () => parents.collection.cleanup(),
      () => children.collection.cleanup(),
      () => absent.collection.cleanup(),
    ])
  }
}

describe(`functional projection output compatibility`, () => {
  oracleProperty({
    id: `includes-functional-projection.operator`,
    law: {
      statement: operatorLaw,
      authority: `The functional-projection contract in packages/db/src/query/live/ARCHITECTURE.md, stated above.`,
      limits: `The 18 enumerated form, operator, and include-read cells over controlled source Collections; no arbitrary callback body, provider timing, or other recursive shape.`,
    },
    owns: [
      `src/collection/index.ts#createCollection`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
    ],
    histories: operatorCells,
    label: ({ form, operator, readsInclude }) =>
      `${form} / ${operator} / reads-include=${readsInclude} consumes the projected value`,
    resolve: (cell) => ({ ...cell }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(operatorLaw, plan, observe, () =>
        judgeOperatorCell(plan),
      ),
    check: forwardAssertionJudgment,
  })

  oracleProperty({
    id: `includes-functional-projection.renamed`,
    law: {
      statement: renamedLaw,
      authority: `The functional-projection contract in packages/db/src/query/live/ARCHITECTURE.md, stated above.`,
      limits: `The 24 enumerated form, projection, consumer, and sibling cells over controlled source Collections; no arbitrary callback body, provider timing, or other recursive shape.`,
    },
    owns: [
      `src/collection/index.ts#createCollection`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
    ],
    histories: renamedCells,
    label: ({ form, consumer, projection, withSibling }) =>
      `${form} / ${projection} / ${consumer} / sibling=${withSibling} materializes inputs before renaming them`,
    resolve: (cell) => ({ ...cell }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(renamedLaw, plan, observe, () =>
        judgeRenamedCell(plan),
      ),
    check: forwardAssertionJudgment,
  })
})

describe(`functional include projection boundary grammar`, () => {
  oracleProperty({
    id: `includes-functional-projection.boundary`,
    law: {
      statement: boundaryLaw,
      authority: `The functional-projection contract in packages/db/src/query/live/ARCHITECTURE.md, stated above.`,
      limits: `The 81 enumerated boundary, form, output, and initial-state cells, including the ordered-pair cells, over controlled source Collections; no arbitrary callback body, provider timing, or other recursive shape.`,
    },
    owns: [
      `src/collection/index.ts#createCollection`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
    ],
    histories: [...cells, ...orderedPairCells],
    label: ({ boundary, form, output, initial }) =>
      `${boundary} / ${form} / ${output} / ${initial}`,
    resolve: (cell) => ({ ...cell }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(boundaryLaw, plan, observe, () =>
        judgeBoundaryCell(plan),
      ),
    check: forwardAssertionJudgment,
  })
})

// The rejection is synchronous. Cross the same public construction path with
// each runtime environment, then compare the thrown Error with the frozen
// site's documented text and code. Callback entry is a separate observation.
// An opaque fn.select callback cannot supply GROUP BY's statically inspected
// select expressions (live-queries.md, Functional Select; errors.md#error-51).
// The same callback without grouping remains a valid row projection. Vary the
// source rows in both forms so blanket rejection cannot satisfy this law.
type GroupedFunctionHistory = { grouped: boolean; count: number; base: number }
const groupedFunctionStates = [
  `grouped function`,
  `ungrouped function`,
] as const
const groupedFunctionState = ({ grouped }: GroupedFunctionHistory) =>
  grouped ? groupedFunctionStates[0] : groupedFunctionStates[1]
const requiredGroupedFunction = new WeakMap<GroupedFunctionHistory, string>()
const groupedFunctionConstructions = [true, false].flatMap((grouped) =>
  Array.from({ length: 5 }, (_, index) => ({
    name: `${groupedFunctionState({ grouped, count: 1, base: 0 })}/${index}`,
    enters: [grouped ? groupedFunctionStates[0] : groupedFunctionStates[1]],
    build(sample: GroupedFunctionHistory): GroupedFunctionHistory {
      const history = { ...sample, grouped }
      requiredGroupedFunction.set(history, groupedFunctionState(history))
      return history
    },
  })),
)
const groupedFunctionLaw = `Functional selection with GROUP BY throws FnSelectWithGroupByError before callback entry; the ungrouped projection publishes each source row.`
const groupedFunctionReachLaw = `Each constructed functional-selection history reaches its declared grouping admission path.`
oracleProperty({
  id: `includes-functional-projection.grouped-admission`,
  law: {
    statement: groupedFunctionLaw,
    authority: `docs/guides/live-queries.md, Functional Select: fn.select cannot be used with groupBy because grouped selects require static aggregate analysis; docs/errors.md#error-51.`,
    limits: `Direct public live-query construction over one controlled source with one through four rows, an opaque row projection, and one grouping key. Nested includes and provider timing are outside this admission law.`,
  },
  owns: [`src/query/compiler/index.ts#compileQueryInternal`],
  histories: {
    arbitrary: fc.record({
      grouped: fc.boolean(),
      count: fc.integer({ min: 1, max: 4 }),
      base: fc.integer({ min: -100, max: 100 }),
    }),
    runs: 16,
    fixedSeeds: [51],
    states: groupedFunctionStates,
    constructed: groupedFunctionConstructions,
  },
  resolve: (history) => ({
    ...history,
    requiredState:
      requiredGroupedFunction.get(history) ?? groupedFunctionState(history),
  }),
  model({ grouped, count, base }) {
    return {
      error: grouped ? `FnSelectWithGroupByError` : `none`,
      callbackEntered: !grouped,
      rows: grouped
        ? []
        : Array.from({ length: count }, (_, id) => ({ id, value: base + id })),
    }
  },
  async driver(history, observe) {
    const source = createControlledCollection(
      `grouped-function-source`,
      Array.from({ length: history.count }, (_, id) => ({
        id,
        group: id % 2,
        value: history.base + id,
      })),
    ).collection
    let cleanupLive: (() => Promise<void>) | undefined
    let callbackEntries = 0
    const admission = { entered: false }
    let error = `none`
    let rows: Array<{ id: number; value: number }> = []
    try {
      try {
        const live = createLiveQueryCollection({
          query(q) {
            admission.entered = true
            const input = q.from({ row: source })
            const project = ({
              row,
            }: {
              row: { id: number; value: number }
            }) => {
              callbackEntries++
              return { id: row.id, value: row.value }
            }
            return history.grouped
              ? input.groupBy(({ row }) => row.group).fn.select(project)
              : input.fn.select(project)
          },
        })
        cleanupLive = () => live.cleanup()
        await live.preload()
        rows = live.toArray
          .map((row) => ({ id: row.id, value: row.value }))
          .sort((left, right) => left.id - right.id)
      } catch (failure) {
        error =
          failure instanceof FnSelectWithGroupByError
            ? `FnSelectWithGroupByError`
            : failure instanceof Error
              ? failure.name
              : String(failure)
      }
      observe(`functional grouping admission`, {
        error,
        callbackEntered: callbackEntries > 0,
        rows,
      })
      if (admission.entered) observe(`reach`, groupedFunctionState(history))
    } finally {
      await cleanupLive?.()
      await source.cleanup()
    }
  },
  check({ requiredState }, trace, expected) {
    if (
      !trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `reach` && value === requiredState,
      )
    )
      return violation(
        `functional grouping reach`,
        `The construction did not enter its grouping path.`,
        groupedFunctionReachLaw,
      )
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `functional grouping admission`,
    )?.value
    return (
      differs(
        `functional grouping admission`,
        groupedFunctionLaw,
        actual,
        expected,
      ) ?? pass
    )
  },
  calibrations: groupedFunctionConstructions.map(({ name }) => ({
    name: `${name}: rejects missing grouping admission`,
    law: groupedFunctionReachLaw,
    history: { constructed: name },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

const projectionDiagnosticModes = [
  `development`,
  `production`,
  `processless`,
] as const
type ProjectionDiagnosticHistory = {
  mode: (typeof projectionDiagnosticModes)[number]
  boundary: (typeof boundaries)[number]
  initial: (typeof initialStates)[number]
  opaque: boolean
}
const projectionDiagnosticStates = projectionDiagnosticModes.flatMap((mode) =>
  boundaries.map((boundary) => ({
    mode,
    boundary,
    name: `${mode}/${boundary}`,
  })),
)
const requiredProjectionDiagnostic = new WeakMap<
  ProjectionDiagnosticHistory,
  string
>()

function requireProjectionDiagnostic(
  sample: ProjectionDiagnosticHistory,
  { mode, boundary }: Pick<ProjectionDiagnosticHistory, `mode` | `boundary`>,
) {
  const history = { ...sample, mode, boundary }
  requiredProjectionDiagnostic.set(history, `${mode}/${boundary}`)
  return history
}

const projectionDiagnosticLaw = `Constructing a functional projection over a Collection-valued include throws Error 128 before entering the callback. Development exposes the documented text, and production or a process-less runtime exposes the documented code line.`

oracleProperty({
  id: `includes-functional-projection.rejection-diagnostics`,
  law: {
    statement: projectionDiagnosticLaw,
    authority: `The functional-projection contract in packages/db/src/query/live/ARCHITECTURE.md and the message and runtime forms documented in docs/errors.md#error-128.`,
    limits: `Synchronous live-query construction over the three projection boundaries with controlled sources. The process-less case simulates the missing global for that call. It does not exercise a packaged browser bundle or arbitrary user callback bodies.`,
  },
  owns: [`src/query/compiler/index.ts#compileQueryInternal`],
  histories: {
    arbitrary: fc
      .record({
        mode: fc.constantFrom(...projectionDiagnosticModes),
        boundary: fc.constantFrom(...boundaries),
        initial: fc.constantFrom(...initialStates),
        opaque: fc.boolean(),
      })
      .map(
        (sample) => requireProjectionDiagnostic(sample, sample),
        (history) => history as ProjectionDiagnosticHistory,
      ),
    runs: 12,
    fixedSeeds: [128],
    states: projectionDiagnosticStates.map(({ name }) => name),
    constructed: projectionDiagnosticStates.flatMap((state) =>
      Array.from({ length: 3 }, (_, index) => ({
        name: `${state.name}/${index}`,
        enters: [state.name],
        build: (sample: ProjectionDiagnosticHistory) =>
          requireProjectionDiagnostic(sample, state),
      })),
    ),
  },
  resolve: (history) => ({
    ...history,
    required:
      requiredProjectionDiagnostic.get(history) ??
      `${history.mode}/${history.boundary}`,
  }),
  model({ mode }) {
    return {
      errorClass: `Error`,
      message:
        mode === `development`
          ? errorSites[128].template
          : `TanStack DB error 128: https://tanstack.com/db/latest/docs/errors#error-128`,
      callbackEntries: 0,
    }
  },
  async driver({ mode, boundary, initial, opaque }, observe) {
    const parents = createControlledCollection(`diagnostic-parent`, [
      { id: 1, group: 1 },
    ]).collection
    const children = createControlledCollection<Child>(
      `diagnostic-child`,
      initial === `empty` ? [] : [{ id: 2, parentGroup: 1, value: 3 }],
    ).collection
    const absent = createControlledCollection(`diagnostic-absent`, [
      { id: 3 },
    ]).collection
    const runtimeProcess = process
    const previousEnv = runtimeProcess.env.NODE_ENV
    const processDescriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      `process`,
    )
    let live: ReturnType<typeof buildBoundaryQuery> | undefined
    let callbackEntries = 0
    let observedMode: string | undefined
    let diagnostic: { errorClass: string; message: string } | undefined
    let primaryFailure: unknown = noPrimaryFailure
    try {
      if (mode === `processless`) {
        if (
          !processDescriptor ||
          !Reflect.deleteProperty(globalThis, `process`)
        )
          throw new Error(`The fixture could not remove the process global`)
      } else {
        Reflect.set(runtimeProcess.env, `NODE_ENV`, mode)
      }
      try {
        observedMode =
          typeof process === `undefined` ? `processless` : process.env.NODE_ENV
        live = buildBoundaryQuery(
          {
            boundary,
            form: `collection`,
            output: opaque ? `opaque-root` : `record`,
          },
          parents,
          children,
          absent,
          (row) => {
            callbackEntries++
            return opaque
              ? new Projection(row.id, row.kind, row.children, 0)
              : { id: row.id, kind: row.kind, total: 0 }
          },
        )
      } catch (error) {
        diagnostic =
          error instanceof Error
            ? { errorClass: error.constructor.name, message: error.message }
            : { errorClass: typeof error, message: String(error) }
      } finally {
        if (mode === `processless` && processDescriptor) {
          Object.defineProperty(globalThis, `process`, processDescriptor)
        } else if (previousEnv === undefined) {
          Reflect.deleteProperty(runtimeProcess.env, `NODE_ENV`)
        } else {
          Reflect.set(runtimeProcess.env, `NODE_ENV`, previousEnv)
        }
      }
      if (observedMode === mode) observe(`reach`, `${observedMode}/${boundary}`)
      observe(`query construction diagnostic`, {
        ...diagnostic,
        callbackEntries,
      })
    } catch (error) {
      primaryFailure = error
      throw error
    } finally {
      await cleanupAfterOracle(primaryFailure, [
        () => live?.cleanup(),
        () => parents.cleanup(),
        () => children.cleanup(),
        () => absent.cleanup(),
      ])
    }
  },
  check({ required }, trace, expected) {
    const reached = trace.find(
      ({ checkpoint }) => checkpoint === `reach`,
    )?.value
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `query construction diagnostic`,
    )?.value
    return (
      differs(
        `diagnostic runtime`,
        projectionDiagnosticLaw,
        reached,
        required,
      ) ??
      differs(
        `query construction diagnostic`,
        projectionDiagnosticLaw,
        actual,
        expected,
      ) ??
      pass
    )
  },
  calibrations: projectionDiagnosticStates.map(({ name }) => ({
    name: `${name}: rejects a missing runtime state`,
    law: projectionDiagnosticLaw,
    history: { constructed: `${name}/0` },
    corrupt: (trace) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

registerTypedAncestorInputOracle()

registerProjectionConservationOracles()

registerEffectConservationOracles()

registerIgnoredPayloadOracle()

registerIgnoredPayloadIncludeOracle()

registerSharedAuthoredUnionInputOracle()
