// Stable query identity law: two query IRs, expression values, or demand keys
// share an identity only when they are equivalent under the relation that the
// checks below state. The output model, interpretOutputProgram, is a direct
// denotation of a finite literal and wrapper grammar. The generated checker
// and retained fixed/calibration judgments compare compiled outputs and their
// projected identities with that same denotation.
// The generated properties check canonical boolean forms, IN candidates as a
// set, alias renaming, and reference-valued captures against inputs they read.
// The production driver compiles through the public entry point, including
// cold IR that no builder registered. Fixed scenarios and literal identities
// live in ir-stable-identity.test.ts.
import { describe, expect } from 'vitest'
import fc from 'fast-check'
import { createCollection } from '../../src/collection/index.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import {
  BaseQueryBuilder,
  compileExpression,
  createLiveQueryCollection,
  groupKeys,
  include,
  pooledLiveQueries,
  toArray,
} from '../../src/query/index.js'
import {
  GroupingOperatorRequiredError,
  IncludeOperatorRequiredError,
  QueryCompilationError,
} from '../../src/errors.js'
import { getPreparedLiveQueryIdentity } from '../../src/live-query-options.js'
import { Query, getQueryIR } from '../../src/query/builder/index.js'
import {
  and,
  caseWhen,
  count,
  eq,
  gt,
  sum,
} from '../../src/query/builder/functions.js'
import {
  getLoadSubsetDemandKey,
  getQueryIdentity,
} from '../../src/query/ir-stable-identity.js'
import { Func, IncludesSubquery, PropRef, Value } from '../../src/query/ir.js'
import { oracleProperty, pass, violation } from '../oracle-config.js'
import { evaluateReferenceExpression } from '../reference-expression-oracle.js'
import { mockSyncCollectionOptions, withOracleCleanup } from '../utils.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
  rejectAt,
} from '../oracle-assertion-adapter.js'
import {
  createAlphaRenamedIncludesQuery,
  createAlphaRenamedJoinQuery,
  createAlphaRenamedNestedQuery,
  createCorrelatedUnionIncludesQuery,
  createProfileValueQuery,
  createProjectedExpressionQuery,
  createUnionDerivedIncludesQuery,
  createUnionDerivedNestedOutputQuery,
  createUnionDerivedNestedQuery,
  getProjectedExpressionIdentity,
  postsCollection,
  usersCollection,
} from './ir-stable-identity-support.js'
import type { Observation, Verdict } from '../oracle-config.js'
import type { ExtractContext } from '../../src/query/index.js'
import type { BasicExpression, QueryIR } from '../../src/query/ir.js'

// These metamorphic laws specify relations, rather than one literal identity.
// Production identity strings can contain process-local reference handles, so
// the production driver records equality of those strings. The reference
// states which relations each authored transformation promises; the checker
// consumes every relation at its original key-construction/evaluation cut.
function checkIdentityRelations<TPlan>(
  _plan: TPlan,
  trace: ReadonlyArray<Observation>,
  expected: Readonly<Record<string, boolean | null>>,
): Verdict {
  for (const [checkpoint, relation] of Object.entries(expected)) {
    const observation = trace.find((entry) => entry.checkpoint === checkpoint)
    if (observation === undefined)
      return violation(
        `relations`,
        `the ${checkpoint} comparison is missing`,
        `identity relations`,
      )
    try {
      expect(observation.value, checkpoint).toBe(relation)
    } catch (error) {
      return {
        kind: `violation`,
        checkpoint,
        law: `identity relations`,
        difference: String(error),
        cause: error,
      }
    }
  }
  return pass
}

/** Scope is part of query meaning. The input group field and the selected
 * result can differ even when both references are spelled $selected.name.
 * The projected name differs from the input search value by a suffix, so a
 * source row matching the literal distinguishes the predicates. Placing a
 * query as a QueryRef must retain that distinction. The public IR keeps the
 * string sourceAlias that custom Collection consumers can read and spread.
 * A lexical reference carries its nonenumerable binding. Bare and projected
 * references carry no lexical binding.
 */
const groupedHavingInputs = [`flat result union`, `bound source`] as const
const groupedHavingFields = [`$selected`, `ordinary`] as const
const groupedHavingPlacements = [`root`, `query source`] as const
type GroupedHavingIdentityShape = {
  input: (typeof groupedHavingInputs)[number]
  field: (typeof groupedHavingFields)[number]
  placement: (typeof groupedHavingPlacements)[number]
}
type GroupedHavingIdentityHistory = GroupedHavingIdentityShape & {
  seed: number
}
const groupedHavingIdentityState = ({
  input,
  field,
  placement,
}: GroupedHavingIdentityShape) => `${placement}, ${input}, ${field}`
const groupedHavingIdentityShapes = groupedHavingInputs.flatMap((input) =>
  groupedHavingFields.flatMap((field) =>
    groupedHavingPlacements.map((placement) => ({ input, field, placement })),
  ),
)
const requiredGroupedHavingIdentity = new WeakMap<
  GroupedHavingIdentityHistory,
  string
>()
const groupedHavingIdentityLaw = `A grouped HAVING preserves its public string alias and distinguishes references to input and SELECT projection in query identity.`

oracleProperty({
  id: `ir-identity.grouped-having-scope`,
  law: {
    statement: groupedHavingIdentityLaw,
    authority: `Live-query ARCHITECTURE.md, Identity and alpha-renaming, live-query guide, Having Clauses, and the public IR.PropRef sourceAlias field for custom Collections.`,
    limits: `Identity of grouped builder plans over a bound source or a flat result union at the root and after QueryRef placement. Compares equivalent reconstructions, sourceAlias on compiled references, and changes the HAVING reference scope or projected field within a plan pair. The aggregate oracle observes publication separately.`,
  },
  owns: [
    `src/query/ir.ts#PropRef.constructor`,
    `src/query/ir-stable-identity.ts#canonicalizeExpression`,
    `src/query/ir-stable-identity.ts#getQueryIdentity`,
  ],
  histories: {
    arbitrary: fc.record({
      input: fc.noShrink(fc.constantFrom(...groupedHavingInputs)),
      field: fc.noShrink(fc.constantFrom(...groupedHavingFields)),
      placement: fc.noShrink(fc.constantFrom(...groupedHavingPlacements)),
      seed: fc.integer({ min: 0, max: 100 }),
    }),
    runs: 16,
    fixedSeeds: [2326],
    states: groupedHavingIdentityShapes.map(groupedHavingIdentityState),
    constructed: groupedHavingIdentityShapes.map((shape) => ({
      name: groupedHavingIdentityState(shape),
      enters: [groupedHavingIdentityState(shape)],
      build(sample: GroupedHavingIdentityHistory) {
        const history = { ...sample, ...shape }
        requiredGroupedHavingIdentity.set(
          history,
          groupedHavingIdentityState(shape),
        )
        return history
      },
    })),
  },
  resolve(history) {
    return {
      ...history,
      literal: `matches-input-${history.seed}`,
      requiredState: requiredGroupedHavingIdentity.get(history),
    }
  },
  model: () => ({
    'bare IR omits alias and binding': true,
    'input IR source alias': true,
    'projection IR source alias': true,
    'rebuilt input scope': true,
    'rebuilt projection scope': true,
    'different scope': false,
    'different projected field': false,
  }),
  driver(plan, observe) {
    const build = (
      readsInput: boolean,
      projectedField: `name` | `alternate`,
    ) => {
      const q = new Query()
      const project = () => ({
        name: `${plan.literal}!`,
        alternate: plan.literal,
      })
      if (plan.input === `bound source`) {
        const grouped = q
          .from({ [plan.field]: usersCollection })
          .groupBy(groupKeys((refs) => refs[plan.field]!.name))
        const filtered = readsInput
          ? grouped.having((refs) => eq(refs[plan.field]!.name, plan.literal))
          : grouped
        const selected = filtered.select(project)
        return readsInput
          ? selected
          : selected.having(({ $selected }) =>
              eq($selected[projectedField], plan.literal),
            )
      }
      const grouped = q
        .unionAll(
          q.from({ user: usersCollection }).select(({ user }) => ({
            $selected: { name: user.name },
            ordinary: { name: user.name },
          })),
          q.from({ post: postsCollection }).select(({ post }) => ({
            $selected: { name: post.title },
            ordinary: { name: post.title },
          })),
        )
        .groupBy(groupKeys((refs) => refs[plan.field].name))
      const filtered = readsInput
        ? grouped.having((refs) => eq(refs[plan.field].name, plan.literal))
        : grouped
      const selected = filtered.select(project)
      return readsInput
        ? selected
        : selected.having(({ $selected }) =>
            eq($selected[projectedField], plan.literal),
          )
    }
    const planIR = (
      readsInput: boolean,
      field: `name` | `alternate` = `name`,
    ) => {
      const inner = build(readsInput, field)
      return getQueryIR(
        plan.placement === `root`
          ? inner
          : new Query().from({ grouped: inner }),
      )
    }
    const carriesAlias = (
      query: QueryIR,
      alias: string,
      expectsBinding: boolean,
    ) => {
      const grouped = query.from.type === `queryRef` ? query.from.query : query
      const having = grouped.having?.[0]
      if (having === undefined || !(`type` in having) || having.type !== `func`)
        return false
      const ref = having.args[0]
      if (ref?.type !== `ref`) return false
      const publicFields = { ...ref }
      const binding = Object.getOwnPropertyDescriptor(ref, `bindingId`)
      return (
        ref.sourceAlias === alias &&
        publicFields.sourceAlias === alias &&
        Object.getOwnPropertySymbols(publicFields).length === 0 &&
        (expectsBinding
          ? typeof binding?.value === `string` && binding.enumerable === false
          : binding === undefined)
      )
    }
    const bare = new PropRef([plan.field])
    observe(
      `bare IR omits alias and binding`,
      !Object.hasOwn(bare, `sourceAlias`) && !Object.hasOwn(bare, `bindingId`),
    )
    const inputIR = planIR(true)
    const projectionIR = planIR(false)
    observe(
      `input IR source alias`,
      carriesAlias(inputIR, plan.field, plan.input === `bound source`),
    )
    observe(
      `projection IR source alias`,
      carriesAlias(projectionIR, `$selected`, false),
    )
    const input = getQueryIdentity(inputIR)
    const projection = getQueryIdentity(projectionIR)
    observe(`rebuilt input scope`, input === getQueryIdentity(planIR(true)))
    observe(
      `rebuilt projection scope`,
      projection === getQueryIdentity(planIR(false)),
    )
    observe(`different scope`, input === projection)
    observe(
      `different projected field`,
      projection === getQueryIdentity(planIR(false, `alternate`)),
    )
    const inputFrom = inputIR.from
    const samePlacement = inputFrom.type === projectionIR.from.type
    const placed = inputFrom.type === `queryRef`
    const groupedFrom = placed ? inputFrom.query.from : inputFrom
    if (
      samePlacement &&
      (groupedFrom.type === `unionAll` || groupedFrom.type === `collectionRef`)
    ) {
      observe(
        `reach`,
        groupedHavingIdentityState({
          ...plan,
          input:
            groupedFrom.type === `unionAll`
              ? `flat result union`
              : `bound source`,
          placement: placed ? `query source` : `root`,
        }),
      )
    }
  },
  check(plan, trace, expected) {
    const judgment = checkIdentityRelations(plan, trace, expected)
    if (judgment.kind !== `pass`) return judgment
    return trace.find(({ checkpoint }) => checkpoint === `reach`)?.value ===
      (plan.requiredState ?? groupedHavingIdentityState(plan))
      ? pass
      : violation(
          `reach`,
          `The constructed HAVING scopes were not observed.`,
          groupedHavingIdentityLaw,
        )
  },
  calibrations: groupedHavingIdentityShapes.map((shape) => ({
    name: `${groupedHavingIdentityState(shape)} rejects missing constructed reach`,
    law: groupedHavingIdentityLaw,
    history: { constructed: groupedHavingIdentityState(shape) },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/** ORDER BY can name the source before projection or the projected result
 * afterward. The two rank columns sort in opposite directions. When both
 * references are spelled $selected.rank, the spelling cannot choose which
 * rank the query uses or whether the two plans share a cache identity.
 */
const orderedScopeInputs = [
  `bound source`,
  `flat result union`,
  `bounded on-demand source`,
] as const
const orderedScopeColumns = [`$selected`, `ordinary`] as const
type OrderedScopeShape = {
  input: (typeof orderedScopeInputs)[number]
  column: (typeof orderedScopeColumns)[number]
}
type OrderedScopeHistory = OrderedScopeShape & { seed: number }
const orderedScopeState = ({ input, column }: OrderedScopeShape) =>
  `${input}, ${column}`
const orderedScopeShapes = orderedScopeInputs.flatMap((input) =>
  orderedScopeColumns.map((column) => ({ input, column })),
)
const requiredOrderedScope = new WeakMap<OrderedScopeHistory, string>()
const orderedScopeLaw = `ORDER BY reads the scope named at construction, and queries that can publish opposite orderings have different identities.`

oracleProperty({
  id: `ir-identity.selected-ordering-scope`,
  law: {
    statement: orderedScopeLaw,
    authority: `Live-query guide, Ordering, Ordering by SELECT Fields, and Query-Branch unionAll. Live-query ARCHITECTURE.md, Identity and alpha-renaming.`,
    limits: `Two eager rows with opposing input and projected ranks. Compares source and SELECT ordering at preload and query identity at construction. Covers an ordinary or $selected field on a bound source or flat union result. A finite on-demand receiver serves the raw provider field and compares the requested order and visible winner.`,
  },
  owns: [
    `src/query/builder/ref-proxy.ts#createRefProxyWithSelected`,
    `src/query/ir.ts#followRef`,
    `src/query/compiler/evaluators.ts#compileRef`,
    `src/query/ir-stable-identity.ts#canonicalizeExpression`,
    `src/query/ir-stable-identity.ts#getQueryIdentity`,
    `src/query/compiler/order-by.ts#processOrderBy`,
    `src/query/compiler/index.ts#compileQueryInternal`,
  ],
  histories: {
    arbitrary: fc.record({
      input: fc.noShrink(fc.constantFrom(...orderedScopeInputs)),
      column: fc.noShrink(fc.constantFrom(...orderedScopeColumns)),
      seed: fc.integer({ min: 0, max: 100 }),
    }),
    runs: 12,
    fixedSeeds: [2326],
    states: orderedScopeShapes.map(orderedScopeState),
    constructed: orderedScopeShapes.map((shape) => ({
      name: orderedScopeState(shape),
      enters: [orderedScopeState(shape)],
      build(sample: OrderedScopeHistory) {
        const history = { ...sample, ...shape }
        requiredOrderedScope.set(history, orderedScopeState(shape))
        return history
      },
    })),
  },
  resolve(history) {
    return {
      ...history,
      requiredState: requiredOrderedScope.get(history),
      rows: [
        { id: 1, rank: history.seed, projectedRank: history.seed + 1 },
        { id: 2, rank: history.seed + 1, projectedRank: history.seed },
      ],
    }
  },
  model(plan) {
    const limit = plan.input === `bounded on-demand source` ? 1 : undefined
    const positionBy = (field: `rank` | `projectedRank`) =>
      plan.rows
        .slice()
        .sort((left, right) => left[field] - right[field])
        .map(({ id }) => id)
        .slice(0, limit)
    return {
      'source order': positionBy(`rank`),
      'projection order': positionBy(`projectedRank`),
      'wrong finite provider fields': [],
      'same query identity': false,
      reach: plan.requiredState ?? orderedScopeState(plan),
    }
  },
  async driver(plan, observe) {
    type Row = (typeof plan.rows)[number]
    const source = (name: string, initialData: Array<Row>) =>
      createCollection(
        mockSyncCollectionOptions({
          id: `ordering-scope-${name}`,
          getKey: (row: Row) => row.id,
          initialData,
        }),
      )
    const installed = new Set<number>()
    const wrongFields: Array<unknown> = []
    let expectedProviderField: keyof Row = `rank`
    const bounded = plan.input === `bounded on-demand source`
    const bound = bounded
      ? createCollection<Row, number>({
          id: `ordering-scope-on-demand`,
          getKey: (row) => row.id,
          syncMode: `on-demand`,
          autoIndex: `eager`,
          defaultIndexType: BTreeIndex,
          sync: {
            sync(operations) {
              operations.markReady()
              return {
                async loadSubset(options) {
                  const expression = options.orderBy?.[0]?.expression
                  const path = expression?.type === `ref` ? expression.path : []
                  const field = path.length === 1 ? path[0] : undefined
                  if (
                    options.limit !== undefined &&
                    field !== expectedProviderField
                  )
                    wrongFields.push(path)
                  const matching = plan.rows.filter((row) =>
                    [options.where, options.cursor?.whereFrom].every(
                      (predicate) =>
                        predicate === undefined ||
                        evaluateReferenceExpression(predicate, row) === true,
                    ),
                  )
                  if (field === `rank` || field === `projectedRank`)
                    matching.sort((left, right) => left[field] - right[field])
                  const offset = options.cursor ? 0 : (options.offset ?? 0)
                  const end =
                    options.limit === undefined
                      ? undefined
                      : offset + options.limit
                  const fresh = matching
                    .slice(offset, end)
                    .filter(({ id }) => !installed.has(id))
                  if (fresh.length === 0) return
                  operations.begin()
                  for (const row of fresh) {
                    installed.add(row.id)
                    operations.write({ type: `insert`, value: row })
                  }
                  await operations.commit()
                },
              }
            },
          },
        })
      : source(`bound`, plan.rows)
    const left = source(`left`, plan.rows.slice(0, 1))
    const right = source(`right`, plan.rows.slice(1))
    const build = (ordersSource: boolean) => {
      const q = new Query()
      if (plan.input !== `flat result union`) {
        const from = q.from({ [plan.column]: bound })
        const ordered = ordersSource
          ? from.orderBy((refs) => refs[plan.column]!.rank)
          : from
        const selected = ordered.select((refs) => ({
          id: refs[plan.column]!.id,
          rank: refs[plan.column]!.projectedRank,
        }))
        const result = ordersSource
          ? selected
          : selected.orderBy(({ $selected }) => $selected.rank)
        return bounded ? result.limit(1) : result
      }
      const from = q.unionAll(
        q.from({ left }).select(({ left: row }) => ({
          id: row.id,
          $selected: { rank: row.rank },
          ordinary: { rank: row.rank },
          projectedRank: row.projectedRank,
        })),
        q.from({ right }).select(({ right: row }) => ({
          id: row.id,
          $selected: { rank: row.rank },
          ordinary: { rank: row.rank },
          projectedRank: row.projectedRank,
        })),
      )
      const ordered = ordersSource
        ? from.orderBy((refs) => refs[plan.column].rank)
        : from
      const selected = ordered.select(({ id, projectedRank }) => ({
        id,
        rank: projectedRank,
      }))
      return ordersSource
        ? selected
        : selected.orderBy(({ $selected }) => $selected.rank)
    }
    const liveQuery = (query: ReturnType<typeof build>) =>
      createLiveQueryCollection(() => query)
    let sourceOrder: ReturnType<typeof liveQuery> | undefined
    let projectionOrder: ReturnType<typeof liveQuery> | undefined
    let checkpoint = `source order`
    await withOracleCleanup(async () => {
      try {
        const input = build(true)
        const projection = build(false)
        sourceOrder = liveQuery(input)
        await sourceOrder.preload()
        observe(
          checkpoint,
          sourceOrder.toArray.map(({ id }) => id),
        )
        checkpoint = `projection order`
        expectedProviderField = `projectedRank`
        projectionOrder = liveQuery(projection)
        await projectionOrder.preload()
        observe(
          checkpoint,
          projectionOrder.toArray.map(({ id }) => id),
        )
        checkpoint = `same query identity`
        const inputIR = getQueryIR(input)
        observe(
          checkpoint,
          getQueryIdentity(inputIR) ===
            getQueryIdentity(getQueryIR(projection)),
        )
        observe(`wrong finite provider fields`, wrongFields)
        const from = inputIR.from
        if (from.type === `collectionRef` || from.type === `unionAll`) {
          const column =
            from.type === `collectionRef`
              ? from.alias
              : inputIR.orderBy?.[0]?.expression.type === `ref`
                ? inputIR.orderBy[0].expression.path[0]
                : undefined
          if (column === `$selected` || column === `ordinary`)
            observe(
              `reach`,
              orderedScopeState({
                input:
                  from.type === `unionAll`
                    ? `flat result union`
                    : from.collection.config.syncMode === `on-demand`
                      ? `bounded on-demand source`
                      : `bound source`,
                column,
              }),
            )
        }
      } catch (error) {
        observe(
          checkpoint,
          error instanceof Error
            ? { name: error.name, message: error.message }
            : error,
        )
      }
    }, [
      () => projectionOrder?.cleanup(),
      () => sourceOrder?.cleanup(),
      () => bound.cleanup(),
      () => left.cleanup(),
      () => right.cleanup(),
    ])
  },
  check(_plan, trace, expected) {
    for (const [checkpoint, wanted] of Object.entries(expected)) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(wanted))
        return violation(
          checkpoint,
          `The ordered query did not use or retain its declared reference scope.`,
          orderedScopeLaw,
          { expected: wanted, actual },
        )
    }
    return pass
  },
  calibrations: orderedScopeShapes.map((shape) => ({
    name: `${orderedScopeState(shape)} rejects missing constructed reach`,
    law: orderedScopeLaw,
    history: { constructed: orderedScopeState(shape) },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/** Persistence stores demand coverage under the exact demand key. These
 * finite records describe the existing saved address format for simple
 * reference predicates, including membership with repeated candidates.
 * Looking up earlier coverage must still use that address after a restart.
 */
const persistedRefPaths = [
  `flat field`,
  `nested field`,
  `qualified field`,
] as const
const persistedOrderPredicates = [`gt`, `gte`, `lt`, `lte`] as const
const persistedRefPredicates = [
  `reference`,
  `eq`,
  ...persistedOrderPredicates,
  `in`,
] as const
type PersistedRefShape = {
  path: (typeof persistedRefPaths)[number]
  predicate: (typeof persistedRefPredicates)[number]
}
type PersistedRefHistory = PersistedRefShape & { seed: number; value: number }
const persistedRefState = ({ path, predicate }: PersistedRefShape) =>
  `${path}, ${predicate}`
const persistedRefShapes = persistedRefPaths.flatMap((path) =>
  persistedRefPredicates.map((predicate) => ({ path, predicate })),
)
const requiredPersistedRef = new WeakMap<PersistedRefHistory, string>()
const persistedRefLaw = `A reference predicate keeps its existing persisted demand coverage address.`

oracleProperty({
  id: `ir-identity.persisted-reference-demand`,
  law: {
    statement: persistedRefLaw,
    authority: `db-sqlite-persistence-core/src/persisted.ts stores settled demand coverage at persisted:coverage:<demand key>. The saved key format for this finite grammar predates the grouped reference-scope repair.`,
    limits: `The demand-key entry point for one reference, a positive integer literal, ordering against signed zero, or a finite positive-integer membership list. Covers flat and nested paths, including explicit qualification, with a fixed finite window size. Persistence I/O belongs to the adapter's receiving oracle.`,
  },
  owns: [
    `src/query/ir-stable-identity.ts#canonicalizeExpression`,
    `src/query/ir-stable-identity.ts#getLoadSubsetDemandKey`,
  ],
  histories: {
    arbitrary: fc.record({
      path: fc.noShrink(fc.constantFrom(...persistedRefPaths)),
      predicate: fc.noShrink(fc.constantFrom(...persistedRefPredicates)),
      seed: fc.integer({ min: 0, max: 30 }),
      value: fc.integer({ min: 1, max: 4 }),
    }),
    runs: 16,
    fixedSeeds: [2326],
    states: persistedRefShapes.map(persistedRefState),
    constructed: persistedRefShapes.map((receiverShape) => ({
      name: persistedRefState(receiverShape),
      enters: [persistedRefState(receiverShape)],
      build(sample: PersistedRefHistory) {
        const history = { ...sample, ...receiverShape }
        requiredPersistedRef.set(history, persistedRefState(receiverShape))
        return history
      },
    })),
  },
  resolve(input) {
    const leaf = `bit-"${input.seed}`
    const sourceAlias =
      input.path === `qualified field` ? `source-${input.seed}` : undefined
    const ordering = persistedOrderPredicates.some(
      (predicate) => predicate === input.predicate,
    )
    return {
      ...input,
      requiredState: requiredPersistedRef.get(input),
      sourceAlias,
      literal: ordering ? -0 : input.value,
      segments:
        input.path === `flat field` ? [leaf] : [sourceAlias ?? `nested`, leaf],
      other: input.value + 5,
    }
  },
  model(plan) {
    const ref = {
      type: `ref`,
      path: plan.segments.map((field) => [`string`, field]),
      ...(plan.sourceAlias === undefined
        ? {}
        : { sourceAlias: [`string`, plan.sourceAlias] }),
    }
    const where =
      plan.predicate === `reference`
        ? ref
        : {
            type: `func`,
            name: plan.predicate,
            args: [
              ref,
              {
                type: `val`,
                value:
                  plan.predicate === `in`
                    ? [
                        `set`,
                        [
                          [`number`, plan.value],
                          [`number`, plan.other],
                        ],
                      ]
                    : [`number`, plan.literal === 0 ? 0 : plan.literal],
              },
            ],
          }
    return `persisted:coverage:${JSON.stringify({
      type: `loadSubsetDemand`,
      query: { type: `loadSubsetQuery`, where },
      limit: [`number`, 2],
    })}`
  },
  driver(plan, observe) {
    const ref = new PropRef<boolean>(plan.segments, plan.sourceAlias)
    const where =
      plan.predicate === `reference`
        ? ref
        : new Func<boolean>(plan.predicate, [
            ref,
            new Value(
              plan.predicate === `in`
                ? [plan.other, plan.value, plan.other]
                : plan.literal,
            ),
          ])
    try {
      observe(
        `coverage address`,
        `persisted:coverage:${getLoadSubsetDemandKey({ where, limit: 2 })}`,
      )
    } catch (error) {
      observe(
        `coverage address`,
        error instanceof Error
          ? { name: error.name, message: error.message }
          : error,
      )
    }
    observe(`reach`, persistedRefState(plan))
  },
  check(plan, trace, expected) {
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `coverage address`,
    )?.value
    if (actual !== expected)
      return violation(
        `coverage address`,
        `The demand no longer addresses its saved coverage.`,
        persistedRefLaw,
        { expected, actual },
      )
    return trace.find(({ checkpoint }) => checkpoint === `reach`)?.value ===
      (plan.requiredState ?? persistedRefState(plan))
      ? pass
      : violation(
          `reach`,
          `The constructed demand address was not observed.`,
          persistedRefLaw,
        )
  },
  calibrations: persistedRefShapes.map((receiverShape) => ({
    name: `${persistedRefState(receiverShape)} rejects missing constructed reach`,
    law: persistedRefLaw,
    history: { constructed: persistedRefState(receiverShape) },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/** Renaming declared sources preserves these plans. Choosing the other
 * declaration with the same member path, or the other flat output path,
 * changes which value the projection can read.
 */
const referenceAddressKinds = [`lexical binding`, `flat output field`] as const
type ReferenceAddressHistory = {
  kind: (typeof referenceAddressKinds)[number]
  seed: number
}
const requiredReferenceAddress = new WeakMap<ReferenceAddressHistory, string>()
const referenceAddressLaw = `Query identity preserves the binding and field path that a projection actually reads.`

oracleProperty({
  id: `ir-identity.reference-addresses`,
  law: {
    statement: referenceAddressLaw,
    authority: `Live-query ARCHITECTURE.md, Identity and alpha-renaming. Structured aliases can change spelling while their binding role and the value read remain fixed.`,
    limits: `Two placements of one Collection under a declared join, and two flat projected fields from a result union. Pairs vary a source alias or change a selected reference. The property judges the query's identity through its exported entry point.`,
  },
  owns: [
    `src/query/ir-stable-identity.ts#canonicalizeExpression`,
    `src/query/ir-stable-identity.ts#getQueryIdentity`,
  ],
  histories: {
    arbitrary: fc.record({
      kind: fc.noShrink(fc.constantFrom(...referenceAddressKinds)),
      seed: fc.integer({ min: 1, max: 50 }),
    }),
    runs: 16,
    fixedSeeds: [2326],
    states: referenceAddressKinds,
    constructed: referenceAddressKinds.map((kind) => ({
      name: kind,
      enters: [kind],
      build(sample: ReferenceAddressHistory) {
        const history = { ...sample, kind }
        requiredReferenceAddress.set(history, kind)
        return history
      },
    })),
  },
  resolve(history) {
    return { ...history, requiredState: requiredReferenceAddress.get(history) }
  },
  model: () => ({ 'renamed sources': true, 'different reference': false }),
  driver(plan, observe) {
    const build = (renamed: boolean, second: boolean) => {
      const q = new Query()
      const firstAlias = `${renamed ? `member` : `first`}-${plan.seed}`
      const secondAlias = `${renamed ? `peer` : `second`}-${plan.seed}`
      if (plan.kind === `lexical binding`) {
        return q
          .from({ [firstAlias]: usersCollection })
          .innerJoin({ [secondAlias]: usersCollection }, (refs) =>
            eq(refs[firstAlias]!.teamId, refs[secondAlias]!.teamId),
          )
          .select((refs) => ({
            value: refs[second ? secondAlias : firstAlias]!.name,
          }))
      }
      return q
        .unionAll(
          q.from({ [firstAlias]: usersCollection }).select((refs) => ({
            details: {
              left: refs[firstAlias]!.name,
              right: refs[firstAlias]!.teamId,
            },
          })),
          q.from({ [secondAlias]: usersCollection }).select((refs) => ({
            details: {
              left: refs[secondAlias]!.name,
              right: refs[secondAlias]!.teamId,
            },
          })),
        )
        .select(({ details }) => ({
          value: second ? details.right : details.left,
        }))
    }
    const identity = (renamed: boolean, second: boolean) =>
      getQueryIdentity(getQueryIR(build(renamed, second)))
    try {
      const original = identity(false, false)
      observe(`renamed sources`, original === identity(true, false))
      observe(`different reference`, original === identity(false, true))
    } catch (error) {
      observe(
        `renamed sources`,
        error instanceof Error
          ? { name: error.name, message: error.message }
          : error,
      )
    }
    observe(`reach`, plan.kind)
  },
  check(plan, trace, expected) {
    const judgment = checkIdentityRelations(plan, trace, expected)
    if (judgment.kind !== `pass`) return judgment
    return trace.find(({ checkpoint }) => checkpoint === `reach`)?.value ===
      (plan.requiredState ?? plan.kind)
      ? pass
      : violation(
          `reach`,
          `The constructed reference address was not observed.`,
          referenceAddressLaw,
        )
  },
  calibrations: referenceAddressKinds.map((kind) => ({
    name: `${kind} rejects missing constructed reach`,
    law: referenceAddressLaw,
    history: { constructed: kind },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/** Each pair can publish a different value on legal input. The construction
 * changes one authored part at a time so a second change cannot mask a lost
 * condition, branch, aggregate, correlation field or materialization mode.
 */
const structuredAddressAxes = [
  `aggregate operator`,
  `aggregate operand`,
  `conditional test`,
  `conditional value`,
  `conditional default presence`,
  `conditional default value`,
  `parent correlation`,
  `child correlation`,
  `parent filter`,
  `materialization`,
  `scalar include field`,
] as const
type StructuredAddressHistory = {
  axis: (typeof structuredAddressAxes)[number]
  seed: number
}
const requiredStructuredAddress = new WeakMap<
  StructuredAddressHistory,
  string
>()
const structuredAddressLaw = `Semantically distinct structured projection choices have distinct query identities.`

oracleProperty({
  id: `ir-identity.structured-projection-addresses`,
  law: {
    statement: structuredAddressLaw,
    authority: `Live-query ARCHITECTURE.md, Identity and the include route relation. Query identity distinguishes a change that can change the published value or shape.`,
    limits: `Builder plans over eager user and post sources. Varies one aggregate, object conditional, or inferred include route input. The parent filter changes a literal while keeping the same route-context fields. Scalar and object includes can use the same child projection shape. Records native query identities. Public publication coverage belongs to the aggregate and include owners.`,
  },
  owns: [
    `src/query/ir-stable-identity.ts#canonicalizeExpression`,
    `src/query/ir-stable-identity.ts#getQueryIdentity`,
  ],
  histories: {
    arbitrary: fc.record({
      axis: fc.noShrink(fc.constantFrom(...structuredAddressAxes)),
      seed: fc.integer({ min: 1, max: 100 }),
    }),
    runs: 16,
    fixedSeeds: [2326],
    states: structuredAddressAxes,
    constructed: structuredAddressAxes.map((axis) => ({
      name: axis,
      enters: [axis],
      build(sample: StructuredAddressHistory) {
        const history = { ...sample, axis }
        requiredStructuredAddress.set(history, axis)
        return history
      },
    })),
  },
  resolve(history) {
    return { ...history, requiredState: requiredStructuredAddress.get(history) }
  },
  model: () => ({ rebuilt: true, changed: false }),
  driver(plan, observe) {
    const query = (changed: boolean) => {
      const q = new Query()
      const source = q.from({ user: usersCollection })
      const varies = (axis: StructuredAddressHistory[`axis`]) =>
        changed && plan.axis === axis
      if (plan.axis.startsWith(`aggregate`)) {
        return source.select(({ user }) => ({
          summary: varies(`aggregate operator`)
            ? count(user.age)
            : sum(varies(`aggregate operand`) ? user.salary : user.age),
        }))
      }
      if (plan.axis.startsWith(`conditional`)) {
        return source.select(({ user }) => {
          const condition = eq(
            user.id,
            plan.seed + Number(varies(`conditional test`)),
          )
          const value = {
            score: varies(`conditional value`) ? user.age : user.salary,
          }
          return {
            summary: varies(`conditional default presence`)
              ? caseWhen(condition, value)
              : caseWhen(condition, value, {
                  score:
                    plan.seed + Number(varies(`conditional default value`)),
                }),
          }
        })
      }
      return source.select(({ user }) => {
        const related = q.from({ post: postsCollection }).where(({ post }) => {
          const matches = eq(
            varies(`parent correlation`) ? user.age : user.id,
            varies(`child correlation`) ? post.views : post.userId,
          )
          return plan.axis === `parent filter`
            ? and(
                matches,
                gt(user.age, plan.seed + Number(varies(`parent filter`))),
              )
            : matches
        })
        if (plan.axis === `scalar include field`) {
          return {
            summary: varies(`scalar include field`)
              ? toArray(related.select(({ post }) => post.title))
              : toArray(
                  related.select(({ post }) => ({
                    __includes_scalar__: post.title,
                  })),
                ),
          }
        }
        const selected = related.select(({ post }) => ({ title: post.title }))
        return {
          summary: varies(`materialization`)
            ? toArray(selected)
            : include(selected),
        }
      })
    }
    const identity = (changed: boolean) =>
      getQueryIdentity(getQueryIR(query(changed)))
    let checkpoint = `rebuilt`
    try {
      const baseline = identity(false)
      observe(checkpoint, baseline === identity(false))
      checkpoint = `changed`
      observe(checkpoint, baseline === identity(true))
    } catch (error) {
      observe(
        checkpoint,
        error instanceof Error
          ? { name: error.name, message: error.message }
          : error,
      )
    }
    observe(`reach`, plan.axis)
  },
  check(plan, trace, expected) {
    const judgment = checkIdentityRelations(plan, trace, expected)
    if (judgment.kind !== `pass`) return judgment
    return trace.find(({ checkpoint }) => checkpoint === `reach`)?.value ===
      (plan.requiredState ?? plan.axis)
      ? pass
      : violation(
          `reach`,
          `The constructed projection choice was not observed.`,
          structuredAddressLaw,
        )
  },
  calibrations: structuredAddressAxes.map((axis) => ({
    name: `${axis} rejects missing constructed reach`,
    law: structuredAddressLaw,
    history: { constructed: axis },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

// The include's child reads the captured parent field. Dropping that capture
// from the supplied IR must reject admission. A live-query pool must therefore
// distinguish the complete and incomplete plans even when the child
// expressions are identical.
const captureFailures = [`omitted capture`, `substituted capture`] as const
type CaptureFailure = (typeof captureFailures)[number]
type CaptureHistory = { failure: CaptureFailure; score: number }
const requiredCapture = new WeakMap<CaptureHistory, CaptureFailure>()
const capturedParentLaw = `A plan that can publish a captured parent field has a different identity from a plan missing that capture.`

oracleProperty({
  id: `ir-identity.captured-parent-admission`,
  law: {
    statement: capturedParentLaw,
    authority: `Live-query ARCHITECTURE.md, Identity and alpha-renaming and Route-context transport. The opt-in operator identity contract permits sharing only equal compilation outcomes.`,
    limits: `One controlled eager parent with one child. The child reads a captured field through a structured SELECT. The fault replaces or omits this field in the supplied include IR. Checks the valid child value and the faulted plan's typed admission error at preload, and the pair's native query identity at construction.`,
  },
  owns: [
    `src/query/ir-stable-identity.ts#canonicalizeExpression`,
    `src/query/ir-stable-identity.ts#getQueryIdentity`,
  ],
  histories: {
    arbitrary: fc.record({
      failure: fc.noShrink(fc.constantFrom(...captureFailures)),
      score: fc.integer({ min: -100, max: 100 }),
    }),
    runs: 8,
    fixedSeeds: [2326],
    states: captureFailures,
    constructed: captureFailures.map((failure) => ({
      name: failure,
      enters: [failure],
      build(sample: CaptureHistory) {
        const history = { ...sample, failure }
        requiredCapture.set(history, failure)
        return history
      },
    })),
  },
  resolve(history) {
    return { ...history, required: requiredCapture.get(history) }
  },
  model(plan) {
    return {
      'complete capture reads the parent': plan.score,
      'incomplete capture rejects': true,
      'same query identity': false,
      reach: plan.required ?? plan.failure,
    }
  },
  async driver(plan, observe) {
    const parent = createCollection(
      mockSyncCollectionOptions({
        id: `identity-capture-parent`,
        getKey: (row: { id: number; score: number; other: number }) => row.id,
        initialData: [{ id: 1, score: plan.score, other: plan.score + 1 }],
      }),
    )
    const child = createCollection(
      mockSyncCollectionOptions({
        id: `identity-capture-child`,
        getKey: (row: { id: number; parentId: number }) => row.id,
        initialData: [{ id: 2, parentId: 1 }],
      }),
    )
    const q = new Query()
    const complete = q.from({ parent }).select(({ parent: row }) => ({
      id: row.id,
      children: toArray(
        q
          .from({ child })
          .where(({ child: related }) => eq(related.parentId, row.id))
          .select(() => ({ score: row.score })),
      ),
    }))
    const ir = getQueryIR(complete)
    const included = ir.select?.children
    const captures =
      included instanceof IncludesSubquery
        ? included.parentProjection
        : undefined
    const capture = captures?.find((ref) => ref.path[1] === `score`)
    let cleanupValid: (() => Promise<void>) | undefined
    let cleanupInvalid: (() => Promise<void>) | undefined
    await withOracleCleanup(async () => {
      if (!(included instanceof IncludesSubquery) || !captures || !capture)
        return
      const changed = new IncludesSubquery(
        included.query,
        included.correlationField,
        included.childCorrelationField,
        included.fieldName,
        included.runtime,
        included.parentFilters,
        plan.failure === `omitted capture`
          ? captures.filter((ref) => ref !== capture)
          : captures.map((ref) =>
              ref === capture
                ? new PropRef([`parent`, `other`], `parent`, capture.bindingId)
                : ref,
            ),
        included.materialization,
        included.scalarField,
      )
      const incomplete = { ...ir, select: { ...ir.select, children: changed } }
      observe(
        `same query identity`,
        getQueryIdentity(ir) === getQueryIdentity(incomplete),
      )
      const missing = changed.parentProjection!
      if (!missing.some((ref) => ref.path[1] === `score`)) {
        observe(
          `reach`,
          missing.length === captures.length
            ? `substituted capture`
            : `omitted capture`,
        )
      }
      const completeCollection = createLiveQueryCollection(() => complete)
      cleanupValid = () => completeCollection.cleanup()
      await completeCollection.preload()
      observe(
        `complete capture reads the parent`,
        completeCollection.toArray[0]?.children[0]?.score,
      )
      try {
        const incompleteCollection = createLiveQueryCollection({
          query: new BaseQueryBuilder<ExtractContext<typeof complete>>(
            incomplete,
          ),
        })
        cleanupInvalid = () => incompleteCollection.cleanup()
        await incompleteCollection.preload()
        observe(`incomplete capture rejects`, false)
      } catch (error) {
        observe(
          `incomplete capture rejects`,
          error instanceof QueryCompilationError,
        )
      }
    }, [
      () => cleanupInvalid?.(),
      () => cleanupValid?.(),
      () => child.cleanup(),
      () => parent.cleanup(),
    ])
  },
  check(_plan, trace, expected) {
    for (const [checkpoint, wanted] of Object.entries(expected)) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      if (actual !== wanted) {
        return violation(
          checkpoint,
          `Expected ${String(wanted)}, observed ${String(actual)}.`,
          capturedParentLaw,
        )
      }
    }
    return pass
  },
  calibrations: captureFailures.map((failure) => ({
    name: `${failure} rejects shared identity`,
    law: capturedParentLaw,
    history: { constructed: failure },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.map((entry) =>
        entry.checkpoint === `same query identity`
          ? { ...entry, value: true }
          : entry,
      ),
  })),
})

const referenceSemanticPairArbitrary = fc.oneof(
  fc
    .array(fc.integer())
    .map((values): [unknown, unknown] => [[...values], [...values]]),
  fc
    .dictionary(fc.string(), fc.integer())
    .map((value): [unknown, unknown] => [{ ...value }, { ...value }]),
  fc
    .array(fc.tuple(fc.string(), fc.integer()))
    .map((entries): [unknown, unknown] => [new Map(entries), new Map(entries)]),
  fc
    .array(fc.integer())
    .map((values): [unknown, unknown] => [new Set(values), new Set(values)]),
  fc
    .int16Array()
    .map((value): [unknown, unknown] => [
      new Int16Array(value),
      new Int16Array(value),
    ]),
)

const outputExpressionPairArbitrary: fc.Arbitrary<{
  first: BasicExpression
  second: BasicExpression
}> = fc.oneof(
  fc.integer().map((value) => ({
    first: new Value(value),
    second: new Value(value),
  })),
  fc.string().map((value) => ({
    first: new Func(`concat`, [new Value(value)]),
    second: new Func(`concat`, [new Value(value)]),
  })),
  fc.uint8Array({ minLength: 1, maxLength: 8 }).map((value) => ({
    first: new Func(`concat`, [new Value(Buffer.from(value))]),
    second: new Func(`concat`, [new Value(new Uint8Array(value))]),
  })),
  fc.constant({
    first: new Value(-0),
    second: new Value(0),
  }),
)

type OutputLiteralPair =
  | { kind: `integer`; value: number; same: boolean }
  | { kind: `string`; value: string; same: boolean }
  | { kind: `signed-zero` }
  | { kind: `binary`; bytes: Array<number>; same: boolean }
type OutputWrapper =
  | { kind: `concat`; suffix: string }
  | { kind: `coalesce` }
  | { kind: `caseWhen`; condition: boolean }
type OutputProgram = {
  literals: OutputLiteralPair
  wrappers: Array<OutputWrapper>
}

function outputLiterals(pair: OutputLiteralPair): [unknown, unknown] {
  switch (pair.kind) {
    case `integer`:
      return [pair.value, pair.value + (pair.same ? 0 : 1)]
    case `string`:
      return [pair.value, pair.same ? pair.value : `${pair.value}!`]
    case `signed-zero`:
      return [-0, 0]
    case `binary`: {
      const value = Buffer.from(pair.bytes)
      // Shared reference is intentional: literal projection preserves it.
      return [value, pair.same ? value : new Uint8Array(pair.bytes)]
    }
  }
}

function buildOutputProgram(
  value: unknown,
  wrappers: Array<OutputWrapper>,
): BasicExpression {
  let expression: BasicExpression = new Value(value)
  for (const wrapper of wrappers) {
    if (wrapper.kind === `concat`)
      expression = new Func(`concat`, [expression, new Value(wrapper.suffix)])
    else if (wrapper.kind === `coalesce`)
      expression = new Func(`coalesce`, [
        new Value(null),
        expression,
        new Value(`fallback`),
      ])
    else
      expression = new Func(`caseWhen`, [
        new Value(wrapper.condition),
        expression,
        new Value(`fallback`),
      ])
  }
  return expression
}

// Direct denotation of this finite grammar, independent of IR/evaluator/hash
// code. These literals never need concat's exceptional-object fallback.
function interpretOutputProgram(
  value: unknown,
  wrappers: Array<OutputWrapper>,
): unknown {
  return wrappers.reduce((current, wrapper) => {
    switch (wrapper.kind) {
      case `concat`:
        return String(current ?? ``) + wrapper.suffix
      case `coalesce`:
        return current ?? `fallback`
      case `caseWhen`:
        return wrapper.condition ? current : `fallback`
    }
  }, value)
}

function observeOutputProgram(program: OutputProgram) {
  return outputLiterals(program.literals).map((literal) => {
    const expression = buildOutputProgram(literal, program.wrappers)
    return {
      expected: interpretOutputProgram(literal, program.wrappers),
      actual: compileExpression(expression)({}),
      identity: getProjectedExpressionIdentity(expression),
    }
  })
}

function assertOutputProgram(
  observations: ReturnType<typeof observeOutputProgram>,
) {
  for (const { actual, expected } of observations) {
    expect(
      Object.is(actual, expected),
      `compiled output must match its own denotation`,
    ).toBe(true)
  }
  const [first, second] = observations
  expect(observations).toHaveLength(2)
  if (first!.identity === second!.identity) {
    expect(
      Object.is(first!.expected, second!.expected),
      `equal identities must preserve output`,
    ).toBe(true)
  }
  if (!Object.is(first!.expected, second!.expected)) {
    expect(first!.identity).not.toBe(second!.identity)
  }
}

type OutputPlan = { program: OutputProgram; literals: [unknown, unknown] }
// Object.is determines the literal reference slot. This grammar can return
// only a retained literal or a primitive; an unknown reference must mismatch.
// Encoding those relations keeps exact Buffer identity and signed zero visible
// without publishing opaque values as framework observation data.
function encodeOutputValue(value: unknown, literals: [unknown, unknown]) {
  const reference = literals.findIndex((literal) => Object.is(literal, value))
  if (reference >= 0) return { kind: `literal`, reference }
  if (
    value !== null &&
    (typeof value === `object` ||
      typeof value === `function` ||
      typeof value === `symbol`)
  )
    return { kind: `other reference` }
  return { kind: `value`, value }
}
function modelOutputProgram(plan: OutputPlan) {
  const values = plan.literals.map((literal) =>
    interpretOutputProgram(literal, plan.program.wrappers),
  )
  return {
    values: values.map((value) => encodeOutputValue(value, plan.literals)),
    sameOutput: Object.is(values[0], values[1]),
  }
}
function checkOutputProgram(
  _plan: OutputPlan,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof modelOutputProgram>,
): Verdict {
  const observation = trace.find(
    ({ checkpoint }) => checkpoint === `output denotation`,
  )
  if (observation === undefined)
    return violation(
      `output denotation`,
      `the composed-output comparison is missing`,
      `output denotation`,
    )
  const actual = observation.value as {
    values: Array<unknown>
    sameIdentity: boolean
  }
  try {
    expect(actual.values).toHaveLength(2)
    for (const [index, value] of actual.values.entries())
      expect(value, `compiled output must match its own denotation`).toEqual(
        expected.values[index],
      )
    if (actual.sameIdentity)
      expect(expected.sameOutput, `equal identities must preserve output`).toBe(
        true,
      )
    if (!expected.sameOutput) expect(actual.sameIdentity).toBe(false)
  } catch (error) {
    return {
      kind: `violation`,
      checkpoint: `output denotation`,
      law: `output denotation`,
      difference: String(error),
      cause: error,
    }
  }
  return pass
}

const outputProgramArbitrary: fc.Arbitrary<OutputProgram> = fc.record({
  literals: fc.oneof(
    fc.record({
      kind: fc.constant(`integer` as const),
      value: fc.integer({ min: -100, max: 100 }),
      same: fc.boolean(),
    }),
    fc.record({
      kind: fc.constant(`string` as const),
      value: fc.string({ maxLength: 8 }),
      same: fc.boolean(),
    }),
    fc.constant({ kind: `signed-zero` as const }),
    fc.record({
      kind: fc.constant(`binary` as const),
      bytes: fc.array(fc.integer({ min: 0, max: 255 }), {
        minLength: 1,
        maxLength: 6,
      }),
      same: fc.boolean(),
    }),
  ),
  wrappers: fc.array(
    fc.oneof(
      fc.record({
        kind: fc.constant(`concat` as const),
        suffix: fc.string({ maxLength: 4 }),
      }),
      fc.constant({ kind: `coalesce` as const }),
      fc.record({
        kind: fc.constant(`caseWhen` as const),
        condition: fc.boolean(),
      }),
    ),
    { minLength: 1, maxLength: 3 },
  ),
})

describe(`semantic expression identity`, () => {
  const age = new PropRef<number>([`user`, `age`])
  const active = new PropRef<boolean>([`user`, `active`])
  type EquivalentExpressionPair = {
    original: BasicExpression<boolean>
    equivalent: BasicExpression<boolean>
  }

  const comparisonPairArbitrary: fc.Arbitrary<EquivalentExpressionPair> = fc
    .record({
      operator: fc.constantFrom<`gt` | `gte` | `lt` | `lte`>(
        `gt`,
        `gte`,
        `lt`,
        `lte`,
      ),
      threshold: fc.integer(),
    })
    .map(({ operator, threshold }) => {
      const inverse: Record<`gt` | `gte` | `lt` | `lte`, string> = {
        gt: `lt`,
        gte: `lte`,
        lt: `gt`,
        lte: `gte`,
      }
      return {
        original: new Func<boolean>(operator, [age, new Value(threshold)]),
        equivalent: new Func<boolean>(inverse[operator], [
          new Value(threshold),
          age,
        ]),
      }
    })
  const equalityPairArbitrary: fc.Arbitrary<EquivalentExpressionPair> = fc
    .boolean()
    .map((value) => ({
      original: new Func<boolean>(`eq`, [active, new Value(value)]),
      equivalent: new Func<boolean>(`eq`, [new Value(value), active]),
    }))
  const membershipPairArbitrary: fc.Arbitrary<EquivalentExpressionPair> = fc
    .uniqueArray(fc.integer(), { minLength: 1, maxLength: 8 })
    .map((values) => ({
      original: new Func<boolean>(`in`, [age, new Value(values)]),
      equivalent: new Func<boolean>(`in`, [
        age,
        new Value([...values].reverse().concat(values[0]!)),
      ]),
    }))
  const atomicExpressionPairArbitrary = fc.oneof(
    comparisonPairArbitrary,
    equalityPairArbitrary,
    membershipPairArbitrary,
  )
  const equivalentExpressionPairArbitrary = fc.oneof(
    { weight: 3, arbitrary: atomicExpressionPairArbitrary },
    {
      weight: 2,
      arbitrary: fc
        .tuple(
          fc.constantFrom(`and`, `or`),
          atomicExpressionPairArbitrary,
          atomicExpressionPairArbitrary,
        )
        .map(([operator, left, right]) => ({
          original: new Func<boolean>(operator, [
            left.original,
            new Func<boolean>(operator, [right.original, left.original]),
          ]),
          equivalent: new Func<boolean>(operator, [
            right.equivalent,
            left.equivalent,
          ]),
        })),
    },
  )

  oracleProperty({
    id: `ir-identity.canonical-expressions`,
    law: {
      statement: `The canonical expression transformations preserve both evaluation and projected identity.`,
      authority: `The semantic expression identity law stated at the start of this owner: inverse comparisons, commutative equality/membership and associative/idempotent boolean forms.`,
      limits: `The unchanged finite expression constructors and integer/boolean sample rows; no arbitrary expression language or SQL-null grammar.`,
    },
    owns: [
      'src/collection/index.ts',
      'src/live-query-options.ts#getPreparedLiveQueryIdentity',
      'src/query/compiler/evaluators.ts#compileExpression',
      'src/query/ir-stable-identity.ts#getLoadSubsetDemandKey',
      'src/query/ir-stable-identity.ts#getQueryIdentity',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/includes-runtime.ts',
      'src/query/pooled-live-query.ts',
    ],
    histories: {
      arbitrary: fc.tuple(
        equivalentExpressionPairArbitrary,
        fc.record({ age: fc.integer(), active: fc.boolean() }),
      ),
      runs: 100,
      fixedSeeds: [],
      states: [],
      constructed: [],
    },
    model: () => ({ semantics: true, identity: true }),
    driver: ([pair, sample], observe) => {
      const row = { user: sample }
      observe(
        `semantics`,
        Object.is(
          compileExpression(pair.original)(row),
          compileExpression(pair.equivalent)(row),
        ),
      )
      observe(
        `identity`,
        getProjectedExpressionIdentity(pair.original) ===
          getProjectedExpressionIdentity(pair.equivalent),
      )
    },
    check: checkIdentityRelations,
  })

  oracleProperty({
    id: `ir-identity.reference-expressions`,
    law: {
      statement: `Distinct reference-semantic captures stay distinct in expression evaluation, projected identity and demand identity.`,
      authority: `The reference-value identity contract stated above; separately allocated arrays, records, Maps, Sets and binary values are distinct captures.`,
      limits: `The unchanged five reference-pair constructors; no arbitrary object graph or cross-runtime identity claim.`,
    },
    owns: [
      'src/collection/index.ts',
      'src/live-query-options.ts#getPreparedLiveQueryIdentity',
      'src/query/compiler/evaluators.ts#compileExpression',
      'src/query/ir-stable-identity.ts#getLoadSubsetDemandKey',
      'src/query/ir-stable-identity.ts#getQueryIdentity',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/includes-runtime.ts',
      'src/query/pooled-live-query.ts',
    ],
    histories: {
      arbitrary: referenceSemanticPairArbitrary,
      runs: 100,
      fixedSeeds: [],
      states: [],
      constructed: [],
    },
    model: () => ({
      firstMatches: true,
      secondMatches: false,
      sameExpressionIdentity: false,
      sameDemandIdentity: false,
    }),
    driver: ([first, second], observe) => {
      const value = new PropRef<unknown>([`row`, `value`])
      const firstPredicate = new Func<boolean>(`eq`, [value, new Value(first)])
      const secondPredicate = new Func<boolean>(`eq`, [
        value,
        new Value(second),
      ])
      const row = { row: { value: first } }
      observe(`firstMatches`, compileExpression(firstPredicate)(row))
      observe(`secondMatches`, compileExpression(secondPredicate)(row))
      observe(
        `sameExpressionIdentity`,
        getProjectedExpressionIdentity(firstPredicate) ===
          getProjectedExpressionIdentity(secondPredicate),
      )
      observe(
        `sameDemandIdentity`,
        getLoadSubsetDemandKey({ where: firstPredicate, limit: 1 }) ===
          getLoadSubsetDemandKey({ where: secondPredicate, limit: 1 }),
      )
    },
    check: checkIdentityRelations,
  })

  const membershipHistories = fc.uniqueArray(
    fc.oneof(fc.integer(), fc.string(), fc.boolean()),
    { minLength: 1, maxLength: 8 },
  )
  oracleProperty({
    id: `ir-identity.membership-set`,
    law: {
      statement: `Reversing and repeating IN candidates preserves membership results, projected identity and demand identity.`,
      authority: `The existing IN-set identity law; each candidate matches, an independently fresh string does not, and nullish operands stay UNKNOWN.`,
      limits: `The unchanged one-to-eight unique finite primitive candidate grammar; no object or non-array membership claim.`,
    },
    owns: [
      'src/collection/index.ts',
      'src/live-query-options.ts#getPreparedLiveQueryIdentity',
      'src/query/compiler/evaluators.ts#compileExpression',
      'src/query/ir-stable-identity.ts#getLoadSubsetDemandKey',
      'src/query/ir-stable-identity.ts#getQueryIdentity',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/includes-runtime.ts',
      'src/query/pooled-live-query.ts',
    ],
    histories: {
      arbitrary: membershipHistories,
      runs: 100,
      fixedSeeds: [],
      states: [],
      constructed: [],
    },
    resolve: (candidates) => {
      let nonmember = `not a candidate`
      while (candidates.includes(nonmember)) nonmember += `!`
      return {
        candidates,
        operands: [...candidates, nonmember, null, undefined],
      }
    },
    model: ({ candidates }) => {
      const expected: Record<string, boolean | null> = {}
      for (let index = 0; index < candidates.length + 3; index++) {
        const result =
          index < candidates.length
            ? true
            : index === candidates.length
              ? false
              : null
        expected[`ordered ${index}`] = result
        expected[`reordered ${index}`] = result
      }
      expected.sameExpressionIdentity = true
      expected.sameDemandIdentity = true
      return expected
    },
    driver: ({ candidates, operands }, observe) => {
      const value = new PropRef<unknown>([`row`, `value`])
      const ordered = new Func<boolean>(`in`, [value, new Value(candidates)])
      const reordered = new Func<boolean>(`in`, [
        value,
        new Value([...candidates].reverse().concat(candidates[0]!)),
      ])
      for (const [index, candidate] of operands.entries()) {
        const row = { row: { value: candidate } }
        observe(`ordered ${index}`, compileExpression(ordered)(row))
        observe(`reordered ${index}`, compileExpression(reordered)(row))
      }
      observe(
        `sameExpressionIdentity`,
        getProjectedExpressionIdentity(ordered) ===
          getProjectedExpressionIdentity(reordered),
      )
      observe(
        `sameDemandIdentity`,
        getLoadSubsetDemandKey({ where: ordered }) ===
          getLoadSubsetDemandKey({ where: reordered }),
      )
    },
    check: checkIdentityRelations,
  })
})

describe(`stable QueryIR identity smoke test`, () => {
  oracleProperty({
    id: `ir-identity.lexical-aliases`,
    law: {
      statement: `Alpha-renaming source aliases preserves explicit join, nested-query and include identity.`,
      authority: `ARCHITECTURE.md's alpha-renaming law and the existing lexical-alias identity contract.`,
      limits: `The unchanged four-unique-alias grammar and three query constructors; no implicit output-shape or captured-shadowing claim.`,
    },
    owns: [
      'src/collection/index.ts',
      'src/live-query-options.ts#getPreparedLiveQueryIdentity',
      'src/query/compiler/evaluators.ts#compileExpression',
      'src/query/ir-stable-identity.ts#getLoadSubsetDemandKey',
      'src/query/ir-stable-identity.ts#getQueryIdentity',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/includes-runtime.ts',
      'src/query/pooled-live-query.ts',
    ],
    histories: {
      arbitrary: fc.uniqueArray(fc.stringMatching(/^[a-z][a-z0-9]{0,8}$/), {
        minLength: 4,
        maxLength: 4,
      }),
      runs: 100,
      fixedSeeds: [],
      states: [],
      constructed: [],
    },
    model: () => ({ join: true, nested: true, includes: true }),
    driver: ([firstUser, firstPost, secondUser, secondPost], observe) => {
      observe(
        `join`,
        getQueryIdentity(
          createAlphaRenamedJoinQuery(firstUser!, firstPost!),
        ) ===
          getQueryIdentity(
            createAlphaRenamedJoinQuery(secondUser!, secondPost!),
          ),
      )
      observe(
        `nested`,
        getQueryIdentity(
          createAlphaRenamedNestedQuery(firstUser!, firstPost!),
        ) ===
          getQueryIdentity(
            createAlphaRenamedNestedQuery(secondUser!, secondPost!),
          ),
      )
      observe(
        `includes`,
        getQueryIdentity(
          createAlphaRenamedIncludesQuery(firstUser!, firstPost!),
        ) ===
          getQueryIdentity(
            createAlphaRenamedIncludesQuery(secondUser!, secondPost!),
          ),
      )
    },
    check: checkIdentityRelations,
  })

  oracleProperty({
    id: `ir-identity.projected-results`,
    law: {
      statement: `Equal query identities imply Object.is-equal projected expression results.`,
      authority: `The output-preservation identity law stated above.`,
      limits: `The unchanged integer, string-concat, binary-concat and signed-zero expression-pair grammar; no converse identity promise.`,
    },
    owns: [
      'src/collection/index.ts',
      'src/live-query-options.ts#getPreparedLiveQueryIdentity',
      'src/query/compiler/evaluators.ts#compileExpression',
      'src/query/ir-stable-identity.ts#getLoadSubsetDemandKey',
      'src/query/ir-stable-identity.ts#getQueryIdentity',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/includes-runtime.ts',
      'src/query/pooled-live-query.ts',
    ],
    histories: {
      arbitrary: outputExpressionPairArbitrary,
      runs: 100,
      fixedSeeds: [],
      states: [],
      constructed: [],
    },
    model: () => ({ equalIdentityPreservesOutput: true }),
    driver: ({ first, second }, observe) => {
      const firstIdentity = getQueryIdentity(
        createProjectedExpressionQuery(first),
      )
      const secondIdentity = getQueryIdentity(
        createProjectedExpressionQuery(second),
      )
      observe(
        `equalIdentityPreservesOutput`,
        firstIdentity !== secondIdentity ||
          Object.is(
            compileExpression(first)({}),
            compileExpression(second)({}),
          ),
      )
    },
    check: checkIdentityRelations,
  })

  oracleProperty({
    id: `ir-identity.output-denotation`,
    law: {
      statement: `Each compiled literal/wrapper program matches its independent denotation, and equal projected identities preserve its exact output.`,
      authority: `The existing interpretOutputProgram denotation and output-sensitive identity law stated above.`,
      limits: `The unchanged literal-pair and one-to-three wrapper grammar; reference leaves are compared by Object.is and no arbitrary JavaScript evaluator claim follows.`,
    },
    owns: [
      'src/collection/index.ts',
      'src/live-query-options.ts#getPreparedLiveQueryIdentity',
      'src/query/compiler/evaluators.ts#compileExpression',
      'src/query/ir-stable-identity.ts#getLoadSubsetDemandKey',
      'src/query/ir-stable-identity.ts#getQueryIdentity',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/includes-runtime.ts',
      'src/query/pooled-live-query.ts',
    ],
    histories: {
      arbitrary: outputProgramArbitrary,
      runs: 200,
      fixedSeeds: [715031],
      states: [],
      constructed: [],
    },
    resolve: (program) => ({
      program,
      literals: outputLiterals(program.literals),
    }),
    model: modelOutputProgram,
    driver: (plan, observe) => {
      const observations = plan.literals.map((literal) => {
        const expression = buildOutputProgram(literal, plan.program.wrappers)
        return {
          actual: encodeOutputValue(
            compileExpression(expression)({}),
            plan.literals,
          ),
          identity: getProjectedExpressionIdentity(expression),
        }
      })
      observe(`output denotation`, {
        values: observations.map(({ actual }) => actual),
        sameIdentity: observations[0]!.identity === observations[1]!.identity,
      })
    },
    check: checkOutputProgram,
  })

  // Named programs: signed zero through coalesce, and binary conversion
  // through a conditional output on both branches. Each is judged by
  // `assertOutputProgram`, the program's own denotation comparison.
  const namedOutputPrograms: Array<OutputProgram> = [
    { literals: { kind: `signed-zero` }, wrappers: [{ kind: `coalesce` }] },
    ...[false, true].map((condition): OutputProgram => ({
      literals: { kind: `binary`, bytes: [65], same: false },
      wrappers: [
        { kind: `concat`, suffix: `` },
        { kind: `caseWhen`, condition },
      ],
    })),
  ]
  const outputProgramLaw = `output denotation`
  oracleProperty({
    id: `ir-identity.output-denotation-fixed`,
    law: {
      statement: `Each compiled literal/wrapper program matches its independent denotation, and equal projected identities preserve its exact output.`,
      authority: `The existing interpretOutputProgram denotation and output-sensitive identity law stated above.`,
      limits: `Three named programs: signed zero through coalesce, and binary conversion through a conditional output with each condition.`,
    },
    owns: [
      'src/collection/index.ts',
      'src/live-query-options.ts#getPreparedLiveQueryIdentity',
      'src/query/compiler/evaluators.ts#compileExpression',
      'src/query/ir-stable-identity.ts#getLoadSubsetDemandKey',
      'src/query/ir-stable-identity.ts#getQueryIdentity',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/includes-runtime.ts',
      'src/query/pooled-live-query.ts',
    ],
    histories: [
      {
        name: `preserves signed zero through coalesce and binary conversion through conditional output`,
        programs: namedOutputPrograms,
      },
    ],
    label: ({ name }) => name,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(outputProgramLaw, plan, observe, () => {
        for (const program of plan.history.programs)
          assertOutputProgram(observeOutputProgram(program))
      }),
    check: forwardAssertionJudgment,
    // The comparison must reject a wrong output that both literals share, and
    // a constant identity, despite their mutual agreement, on the signed-zero
    // coalesce program.
    calibrations: ([`shared-wrong-output`, `constant-identity`] as const).map(
      (fault) => ({
        name: `rejects ${fault} despite mutual agreement`,
        law: outputProgramLaw,
        driver: (
          plan: { history: { programs: Array<OutputProgram> } },
          observe: Parameters<typeof recordAssertionJudgment>[2],
        ) =>
          recordAssertionJudgment(outputProgramLaw, plan, observe, () => {
            const observations = observeOutputProgram(plan.history.programs[0]!)
            assertOutputProgram(observations)
            if (fault === `shared-wrong-output`) {
              for (const observation of observations) observation.actual = 99
            } else {
              for (const observation of observations)
                observation.identity = `constant`
            }
            try {
              assertOutputProgram(observations)
            } catch (error) {
              // Exactly the old matcher: an error whose message matches
              // /expected/ is the comparison rejecting the wrong answer.
              if (error instanceof Error && /expected/.test(error.message))
                rejectAt(`calibration ${fault}`, error)
              throw error
            }
          }),
      }),
    ),
  })

  oracleProperty({
    id: `ir-identity.union-output-aliases`,
    law: {
      statement: `Renaming an outer alias does not bind union-derived output fields as source references.`,
      authority: `The existing union-output identity law stated above and ARCHITECTURE.md's union result scope.`,
      limits: `The unchanged filtered alias grammar and four union-derived query constructors.`,
    },
    owns: [
      'src/collection/index.ts',
      'src/live-query-options.ts#getPreparedLiveQueryIdentity',
      'src/query/compiler/evaluators.ts#compileExpression',
      'src/query/ir-stable-identity.ts#getLoadSubsetDemandKey',
      'src/query/ir-stable-identity.ts#getQueryIdentity',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/includes-runtime.ts',
      'src/query/pooled-live-query.ts',
    ],
    histories: {
      arbitrary: fc
        .stringMatching(/^[a-z][a-z0-9]{0,8}$/)
        .filter(
          (alias) =>
            alias !== `kind` && alias !== `profile` && alias !== `userId`,
        ),
      runs: 100,
      fixedSeeds: [],
      states: [],
      constructed: [],
    },
    model: () => ({
      nested: true,
      nestedOutput: true,
      includes: true,
      correlated: true,
    }),
    driver: (alias, observe) => {
      observe(
        `nested`,
        getQueryIdentity(createUnionDerivedNestedQuery(`kind`)) ===
          getQueryIdentity(createUnionDerivedNestedQuery(alias)),
      )
      observe(
        `nestedOutput`,
        getQueryIdentity(createUnionDerivedNestedOutputQuery(`profile`)) ===
          getQueryIdentity(createUnionDerivedNestedOutputQuery(alias)),
      )
      observe(
        `includes`,
        getQueryIdentity(createUnionDerivedIncludesQuery(`userId`)) ===
          getQueryIdentity(createUnionDerivedIncludesQuery(alias)),
      )
      observe(
        `correlated`,
        getQueryIdentity(createCorrelatedUnionIncludesQuery(`profile`)) ===
          getQueryIdentity(createCorrelatedUnionIncludesQuery(alias)),
      )
    },
    check: checkIdentityRelations,
  })

  oracleProperty({
    id: `ir-identity.reference-queries`,
    law: {
      statement: `Queries with distinct reference-semantic captured values have distinct identity and match only their own capture.`,
      authority: `The existing captured-reference query identity law stated above.`,
      limits: `The unchanged reference-pair grammar and profile-equality query constructor.`,
    },
    owns: [
      'src/collection/index.ts',
      'src/live-query-options.ts#getPreparedLiveQueryIdentity',
      'src/query/compiler/evaluators.ts#compileExpression',
      'src/query/ir-stable-identity.ts#getLoadSubsetDemandKey',
      'src/query/ir-stable-identity.ts#getQueryIdentity',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/includes-runtime.ts',
      'src/query/pooled-live-query.ts',
    ],
    histories: {
      arbitrary: referenceSemanticPairArbitrary,
      runs: 100,
      fixedSeeds: [],
      states: [],
      constructed: [],
    },
    model: () => ({
      firstMatches: true,
      secondMatches: false,
      sameIdentity: false,
    }),
    driver: ([first, second], observe) => {
      const firstQuery = createProfileValueQuery(first)
      const secondQuery = createProfileValueQuery(second)
      const firstPredicate = firstQuery.where![0] as BasicExpression<boolean>
      const secondPredicate = secondQuery.where![0] as BasicExpression<boolean>
      const row = { user: { profile: first } }
      observe(`firstMatches`, compileExpression(firstPredicate)(row))
      observe(`secondMatches`, compileExpression(secondPredicate)(row))
      observe(
        `sameIdentity`,
        getQueryIdentity(firstQuery) === getQueryIdentity(secondQuery),
      )
    },
    check: checkIdentityRelations,
  })
})

type GroupBy = `none` | `bare` | `groupKeys`
type Agg = `none` | `built` | `stripped`
type Inc = `none` | `built` | `stripped`
type Outcome = `compiles` | `groupingRequired` | `includeRequired`

function modelOutcome(groupBy: GroupBy, agg: Agg, inc: Inc): Outcome {
  const grouping = groupBy === `groupKeys` || agg === `built`
  if ((groupBy !== `none` || agg !== `none`) && !grouping)
    return `groupingRequired`
  if (inc === `stripped`) return `includeRequired`
  return `compiles`
}

// The wide-product law: two identity functions may give one identity to two
// queries only when production compiles them to the same outcome. A shared
// identity lets a hook reuse the compiled query and hide the other's error.
// Each `identityOf` is a production identity function, and the outcomes are
// production's compile results, so this compares two production observations
// over every generated combination.
function expectIdentitySharingMatchesOutcome(
  built: ReadonlyArray<{ label: string; ir: QueryIR; outcome: string }>,
  identities: Record<string, (ir: QueryIR) => string>,
): void {
  for (const [name, identityOf] of Object.entries(identities)) {
    const byIdentity = new Map<string, { label: string; outcome: string }>()
    for (const { label, ir, outcome } of built) {
      const identity = identityOf(ir)
      const seen = byIdentity.get(identity)
      if (seen) {
        const checkpoint = `${name} compile outcome for shared identity`
        oracleAssertion(checkpoint, () =>
          expect(
            outcome,
            `${name} identity shared by ${seen.label} and ${label}`,
          ).toBe(seen.outcome),
        )
      } else byIdentity.set(identity, { label, outcome })
    }
  }
}

/**
 * Operator code is part of what a query means. Two queries with one identity
 * may share one compiled live query, so a query that compiles must never share
 * an identity with one that throws for missing operator code: a hook that
 * reuses the compiled query would hide the error. Authority: the opt-in
 * operator contract (a missing operator throws its coded error) and the
 * identity contract above, that equal identities imply equal results.
 *
 * The model predicts the compile outcome from the operator code alone. A
 * groupBy, or an aggregate, needs the grouping compiler, which `groupKeys()`
 * or any aggregate the query builds with `count()` brings. An include needs
 * its runtime. Hand-built IR may lack either. The check runs every
 * combination, compares each outcome with production, and then requires
 * distinct identities for each pair of combinations with different outcomes.
 * Combinations with equal outcomes may share an identity or not.
 */
describe(`operator-code identity`, () => {
  // A copy of an IR node without one field of operator code.
  const without = <T extends object>(node: T, field: string): T =>
    Object.assign(Object.create(Object.getPrototypeOf(node)), node, {
      [field]: undefined,
    })

  function buildIR(groupBy: GroupBy, agg: Agg, inc: Inc): QueryIR {
    const keys = ({ user }: any) => user.teamId
    let query: any = new Query().from({ user: usersCollection })
    if (groupBy === `bare`) query = query.groupBy(keys)
    if (groupBy === `groupKeys`) query = query.groupBy(groupKeys(keys))
    query = query.select(({ user }: any) => ({
      // A grouped select reads its key; one implicit group reads none.
      ...(groupBy === `none` ? {} : { teamId: user.teamId }),
      ...(agg === `none` ? {} : { n: count(user.id) }),
      ...(groupBy === `none` && agg === `none` ? { id: user.id } : {}),
      ...(inc === `none`
        ? {}
        : {
            posts: include(
              new Query()
                .from({ post: postsCollection })
                .where(({ post }) => eq(post.userId, user.id)),
            ),
          }),
    }))
    const ir = getQueryIR(query)
    const select = { ...ir.select! } as Record<string, any>
    if (agg === `stripped`) select.n = without(select.n, `grouping`)
    if (inc === `stripped`) select.posts = without(select.posts, `runtime`)
    return { ...ir, select }
  }

  function productionOutcome(ir: QueryIR): Outcome | `other` {
    try {
      createLiveQueryCollection({ query: new BaseQueryBuilder(ir) as any })
      return `compiles`
    } catch (error) {
      if (error instanceof GroupingOperatorRequiredError)
        return `groupingRequired`
      if (error instanceof IncludeOperatorRequiredError)
        return `includeRequired`
      return `other`
    }
  }

  // Includes beside a grouped select are outside this law; an include joins
  // only the ungrouped, aggregate-free shape.
  const cases = ([`none`, `bare`, `groupKeys`] as const).flatMap((groupBy) =>
    ([`none`, `built`, `stripped`] as const).flatMap((agg) =>
      (groupBy === `none` && agg === `none`
        ? ([`none`, `built`, `stripped`] as const)
        : ([`none`] as const)
      ).map((inc) => ({ groupBy, agg, inc })),
    ),
  )

  // The narrow product, judged by `modelOutcome` and the identity law.
  function runOperatorCodeOutcomes(): void {
    const results = cases.map(({ groupBy, agg, inc }) => {
      const ir = buildIR(groupBy, agg, inc)
      const label = `${groupBy} groupBy, ${agg} aggregate, ${inc} include`
      const outcome = modelOutcome(groupBy, agg, inc)
      const actual = productionOutcome(ir)
      oracleAssertion(`${label} compile outcome`, () =>
        expect(actual).toBe(outcome),
      )
      return { label, outcome, identity: getQueryIdentity(ir) }
    })
    for (const a of results)
      for (const b of results)
        if (a.outcome !== b.outcome)
          oracleAssertion(`identity across different compile outcomes`, () =>
            expect(a.identity, `${a.label} vs ${b.label}`).not.toBe(b.identity),
          )
  }

  /**
   * The wide product: every way the query can hold operator code, each
   * present or missing. The compile outcome here is production's own: the
   * law relates two separate functions, identity and compilation, and the
   * aggregate-select oracle owns which error each shape throws. Several
   * errors may apply to one shape, so a hand model would have to pick one.
   * Each identity function a hook uses must satisfy the law: the IR
   * identity, and the prepared identity with a pool, which takes a shortcut
   * for a query that a pool can serve.
   */
  type Slot = `none` | `built` | `stripped`
  type Include =
    | `none`
    | `field`
    | `field-stripped`
    | `case`
    | `case-stripped`
    | `child-aggregate`
    | `child-aggregate-stripped`
  type Wide = {
    groupBy: GroupBy
    select: Slot
    having: Slot
    orderBy: Slot
    include: Include
    // An `eq` filter and no select make a query that a pool can serve.
    poolable: boolean
  }

  // A deep copy that leaves out operator code: aggregates lose their
  // grouping compiler, includes their runtime. Neither enters an include's
  // child query.
  function strip(node: any, field: `grouping` | `runtime`): any {
    if (Array.isArray(node)) return node.map((item) => strip(item, field))
    if (node === null || typeof node !== `object`) return node
    if (node instanceof IncludesSubquery)
      return field === `runtime` ? without(node, `runtime`) : node
    // A ref's binding is not an own enumerable field, so refs and values
    // stay as they are.
    if (node instanceof PropRef || node instanceof Value) return node
    const copy = Object.create(Object.getPrototypeOf(node))
    for (const [key, value] of Object.entries(node))
      copy[key] =
        key === `collection` || key === `query` ? value : strip(value, field)
    if (field === `grouping` && `grouping` in node && `args` in node)
      copy.grouping = undefined
    return copy
  }

  function buildWide(w: Wide): QueryIR {
    const keys = ({ user }: any) => user.teamId
    const child = (user: any, aggregate: boolean) =>
      include(
        new Query()
          .from({ post: postsCollection })
          .where(({ post }) => eq(post.userId, user.id))
          .select(({ post }) =>
            aggregate ? { n: count(post.id) } : { id: post.id },
          ),
      )
    let query: any = new Query().from({ user: usersCollection })
    if (w.poolable) query = query.where(({ user }: any) => eq(user.teamId, `a`))
    if (w.groupBy === `bare`) query = query.groupBy(keys)
    if (w.groupBy === `groupKeys`) query = query.groupBy(groupKeys(keys))
    if (!w.poolable)
      query = query.select(({ user }: any) => ({
        // One implicit group selects only its aggregate.
        ...(w.groupBy !== `none`
          ? { teamId: user.teamId }
          : w.select === `none`
            ? { id: user.id }
            : {}),
        ...(w.select === `none` ? {} : { n: count(user.id) }),
        ...(w.include === `none`
          ? {}
          : {
              posts: w.include.startsWith(`case`)
                ? caseWhen(
                    eq(user.id, 1),
                    child(user, false),
                    child(user, false),
                  )
                : child(user, w.include.startsWith(`child-aggregate`)),
            }),
      }))
    if (w.having !== `none`)
      query = query.having(({ user }: any) => eq(count(user.id), 2))
    if (w.orderBy !== `none`)
      query = query.orderBy(({ user }: any) => count(user.id))
    const ir = getQueryIR(query)
    const select = ir.select && ({ ...ir.select } as Record<string, any>)
    if (select && w.select === `stripped`)
      select.n = strip(select.n, `grouping`)
    if (
      select &&
      (w.include === `field-stripped` || w.include === `case-stripped`)
    )
      select.posts = strip(select.posts, `runtime`)
    if (select && w.include === `child-aggregate-stripped`)
      select.posts = Object.assign(without(select.posts, `query`), {
        query: {
          ...select.posts.query,
          select: strip(select.posts.query.select, `grouping`),
        },
      })
    return {
      ...ir,
      ...(select ? { select } : {}),
      ...(w.having === `stripped`
        ? { having: strip(ir.having, `grouping`) }
        : {}),
      ...(w.orderBy === `stripped`
        ? { orderBy: strip(ir.orderBy, `grouping`) }
        : {}),
    }
  }

  function wideOutcome(ir: QueryIR): string {
    try {
      createLiveQueryCollection({ query: new BaseQueryBuilder(ir) as any })
      return `compiles`
    } catch (error) {
      return error instanceof Error ? error.constructor.name : `unknown`
    }
  }

  const slots = [`none`, `built`, `stripped`] as const
  const wideCases: Array<Wide> = []
  for (const groupBy of [`none`, `bare`, `groupKeys`] as const)
    for (const select of slots)
      for (const having of slots)
        for (const orderBy of slots)
          for (const inc of [
            `none`,
            `field`,
            `field-stripped`,
            `case`,
            `case-stripped`,
            `child-aggregate`,
            `child-aggregate-stripped`,
          ] as const)
            for (const poolable of [false, true])
              // A query without a select holds no select aggregate or include;
              // an include sits beside no aggregate or grouping, where it
              // could not compile anyway.
              if (
                (!poolable || (select === `none` && inc === `none`)) &&
                (inc === `none` || (groupBy === `none` && select === `none`))
              )
                wideCases.push({
                  groupBy,
                  select,
                  having,
                  orderBy,
                  include: inc,
                  poolable,
                })

  // The wide product, judged by `expectIdentitySharingMatchesOutcome`.
  function runWideOperatorCodeProduct(): void {
    const identities = {
      ir: (ir: QueryIR) => getQueryIdentity(ir),
      pooled: (ir: QueryIR) =>
        JSON.stringify(
          getPreparedLiveQueryIdentity(
            new BaseQueryBuilder(ir),
            pooledLiveQueries,
          ),
        ),
    }
    const built = wideCases.map((w) => {
      const ir = buildWide(w)
      return { label: JSON.stringify(w), ir, outcome: wideOutcome(ir) }
    })
    // The product must reach each outcome the law separates.
    const outcomes = new Set(built.map(({ outcome }) => outcome))
    for (const expected of [
      `compiles`,
      `GroupingOperatorRequiredError`,
      `IncludeOperatorRequiredError`,
    ])
      expect(outcomes, `reaches ${expected}`).toContain(expected)
    expectIdentitySharingMatchesOutcome(built, identities)
  }

  const operatorCodeLaw = {
    statement: `Queries whose operator code changes the compile outcome have distinct identities, for the IR identity and for the prepared identity with a pool.`,
    authority: `The output-sensitive identity law stated above.`,
  }
  oracleProperty({
    id: `ir-identity.operator-code-outcome`,
    law: {
      ...operatorCodeLaw,
      limits: `The groupBy, aggregate, and include product with the independent compile-outcome model.`,
    },
    owns: [
      'src/collection/index.ts',
      'src/live-query-options.ts#getPreparedLiveQueryIdentity',
      'src/query/compiler/evaluators.ts#compileExpression',
      'src/query/ir-stable-identity.ts#getLoadSubsetDemandKey',
      'src/query/ir-stable-identity.ts#getQueryIdentity',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/includes-runtime.ts',
      'src/query/pooled-live-query.ts',
    ],
    histories: [
      `keeps queries whose operator code changes the compile outcome distinct`,
    ],
    label: (name) => name,
    resolve: (name) => ({ name }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`operator-code identity`, plan, observe, () =>
        runOperatorCodeOutcomes(),
      ),
    check: forwardAssertionJudgment,
  })
  oracleProperty({
    id: `ir-identity.operator-code-wide`,
    law: {
      ...operatorCodeLaw,
      limits: `The wide product of operator-code slots, each present or missing, with production's own compile outcome.`,
    },
    owns: [
      'src/collection/index.ts',
      'src/live-query-options.ts#getPreparedLiveQueryIdentity',
      'src/query/compiler/evaluators.ts#compileExpression',
      'src/query/ir-stable-identity.ts#getLoadSubsetDemandKey',
      'src/query/ir-stable-identity.ts#getQueryIdentity',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/includes-runtime.ts',
      'src/query/pooled-live-query.ts',
    ],
    histories: [
      `keeps every operator-code variant with a different compile outcome distinct`,
    ],
    label: (name) => name,
    resolve: (name) => ({ name }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`operator-code identity`, plan, observe, () =>
        runWideOperatorCodeProduct(),
      ),
    check: forwardAssertionJudgment,
  })
})
