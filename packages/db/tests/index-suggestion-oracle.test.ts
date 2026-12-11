/**
 * A collection-size suggestion should reach the developer who must add an
 * index: a large manually indexed Collection with a queried, unindexed field.
 * Eager indexing already creates that index, and a matching manual index needs
 * no suggestion. `IndexDevModeConfig` documents the size threshold; this model
 * compares query metadata with mode, field-index presence, and Collection size.
 *
 * Grammar: manual/default and eager modes; 1,000, 1,001, and 1,101 source
 * rows; no index, a matching index, or an unrelated index; advice enabled or
 * disabled. The production driver builds a public live-query Collection. It
 * checks suggestions and indexes after initial query readiness. This bounded
 * oracle does not judge slow-query timing, repeated query warnings, index
 * benefit, or production-build suppression.
 */
import { fc } from '@fast-check/vitest'
import { D2, MultiSet, output as graphOutput } from '@tanstack/db-ivm'
import { afterEach, describe, expect, vi } from 'vitest'
import { createCollection } from '../src/collection/index.js'
import { BasicIndex } from '../src/indexes/basic-index.js'
import { BTreeIndex } from '../src/indexes/btree-index.js'
import {
  configureIndexDevMode,
  getIndexDevModeConfig,
} from '../src/indexes/index-registry.js'
import { IR, collectionOptions } from '../src/index.js'
import {
  and,
  coalesce,
  eq,
  gt,
  like,
  or,
  subtract,
} from '../src/query/builder/functions.js'
import { Query, getQueryIR } from '../src/query/builder/index.js'
import { compileQuery } from '../src/query/compiler/index.js'
import { createEffect } from '../src/query/effect.js'
import { PropRef, Value } from '../src/query/ir.js'
import { createLiveQueryCollection } from '../src/query/live-query-collection.js'
import { selectWithSuggestedIndex } from './index-advice-example-support.js'
import { evaluateReferenceExpression } from './reference-expression-oracle.js'
import {
  flushPromises,
  mockSyncCollectionOptions,
  withOracleCleanup,
} from './utils.js'
import { oracleProperty, pass, violation } from './oracle-config.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from './oracle-assertion-adapter.js'
import type { IndexSuggestion } from '../src/indexes/index-registry.js'
import type { WindowOptions } from '../src/query/compiler/index.js'
import type { InitialQueryBuilder } from '../src/query/builder/index.js'
import type { OrderByOptimizationInfo } from '../src/query/compiler/order-by.js'
import type { QueryIR } from '../src/query/ir.js'
import type { LoadSubsetOptions, StringCollationConfig } from '../src/types.js'
import type { Observation } from './oracle-config.js'
import type { IndexAdviceSelection } from './index-advice-example-support.js'

type Row = { id: number; url: string }
const originalConfig = getIndexDevModeConfig()

afterEach(() => configureIndexDevMode(originalConfig))

/**
 * The Collection's autoIndex option applies to simple subscription predicates.
 * Typed scalar fields in a conjunction can be indexed, while virtual fields
 * are computed on published rows. Registration, developer advice and a failed
 * construction are public side effects distinct from the filtered row result.
 * With no predicate, every source row passes and no field index is owed.
 */
const subscriptionIndexScenarios = [
  `eager unfiltered`,
  `eager field`,
  `eager conjunction`,
  `eager virtual`,
  `eager disjunction`,
  `eager unsupported field operator`,
  `eager literal`,
  `eager constant comparison`,
  `eager existing index`,
  `eager development advice disabled`,
  `advice field`,
  `advice virtual`,
  `manual indexed virtual`,
  `advice disabled`,
  `advice production`,
  `development build failure`,
  `production build failure`,
  `processless build failure`,
] as const
type SubscriptionIndexHistory = {
  scenario: (typeof subscriptionIndexScenarios)[number]
  rank: number
  firstVirtualKey: boolean
}
type SubscriptionIndexRow = {
  id: number
  status: string
  nested: { rank: number }
}
const requiredIndexScenario = new WeakMap<SubscriptionIndexHistory, string>()
const subscriptionIndexLaw = `Simple subscription predicates receive the configured eager stored-field indexes or eligible development advice. Virtual predicates still filter public rows without index construction or advice. If an index build fails, the subscription remains usable and the warning identifies its field and cause.`

oracleProperty({
  id: `index-suggestion.subscription-indexing`,
  law: {
    statement: subscriptionIndexLaw,
    authority: `CollectionConfig.autoIndex and defaultIndexType, SubscribeChangesOptions.whereExpression, the public index:added event and metadata snapshot, IndexDevModeConfig's size advice, and catalog warning 215. The existing Collection event contract test preserves the name auto:status.`,
    limits: `Three eager source rows and one direct Collection subscription with an initial snapshot. An unfiltered subscription, ordinary and nested scalar predicates, pure or combined virtual predicates, disjunction and literals, existing eligible and ineligible BTrees, disabled advice, and a configured BTree build failure in both warning modes. The process-less case removes the global for the synchronous subscription call, exercising the unbundled environment's missing-process premise.`,
  },
  owns: [
    `src/collection/subscription.ts#CollectionSubscription.constructor`,
    `src/indexes/auto-index.ts#ensureIndexForField`,
    `src/indexes/auto-index.ts#ensureIndexForExpression`,
    `src/indexes/index-registry.ts#checkCollectionSizeForIndex`,
    `src/utils/index-optimization.ts#findIndexForField`,
  ],
  histories: {
    arbitrary: fc.record({
      scenario: fc.constantFrom(...subscriptionIndexScenarios),
      rank: fc.integer({ min: -50, max: 50 }),
      firstVirtualKey: fc.boolean(),
    }),
    runs: 12,
    fixedSeeds: [2326],
    states: subscriptionIndexScenarios,
    constructed: subscriptionIndexScenarios.flatMap((scenario) =>
      Array.from({ length: 5 }, (_, index) => ({
        name: `${scenario}/${index}`,
        enters: [scenario],
        build(sample: SubscriptionIndexHistory) {
          const history = { ...sample, scenario }
          requiredIndexScenario.set(history, scenario)
          return history
        },
      })),
    ),
  },
  resolve(history) {
    const { rank, firstVirtualKey, scenario } = history
    const status = `status-${rank}`
    const rows: Array<SubscriptionIndexRow> = [
      { id: 1, status, nested: { rank } },
      { id: 2, status, nested: { rank: rank + 1 } },
      { id: 3, status: `other`, nested: { rank } },
    ]
    return {
      rows,
      rank,
      scenario,
      status,
      virtualKey: firstVirtualKey ? 1 : 2,
      required: requiredIndexScenario.get(history),
    }
  },
  model({ scenario, rows, rank, status, virtualKey }) {
    const failed = scenario.endsWith(`failure`)
    const manualVirtual = scenario === `manual indexed virtual`
    const existing = scenario === `eager existing index` || manualVirtual
    const compound = scenario === `eager conjunction`
    const statusIndexed =
      scenario === `eager existing index` ||
      compound ||
      scenario === `eager field` ||
      scenario === `eager development advice disabled`
    const paths = manualVirtual
      ? [[`$key`]]
      : compound
        ? [[`nested`, `rank`], [`status`]]
        : statusIndexed
          ? [[`status`]]
          : []
    const accepted = rows
      .filter((row) => {
        if (scenario.endsWith(`virtual`)) return row.id === virtualKey
        if (scenario === `eager disjunction`)
          return row.status === status || row.nested.rank === rank
        if (scenario === `eager unsupported field operator`)
          return row.status.startsWith(`status-`)
        if (
          scenario === `eager literal` ||
          scenario === `eager constant comparison` ||
          scenario === `eager unfiltered`
        )
          return true
        return row.status === status && (!compound || row.nested.rank === rank)
      })
      .map(({ id }) => id)
    return {
      rows: accepted,
      paths,
      added: existing ? [] : paths,
      ordinaryName: statusIndexed && !existing ? `auto:status` : null,
      builds: failed ? 1 : paths.length - Number(existing),
      suggestions:
        scenario === `advice field`
          ? [{ path: [`status`], target: true, size: rows.length }]
          : [],
      warnings: failed ? [{ diagnostic: true, target: true, cause: true }] : [],
      virtualOptimization: scenario.endsWith(`virtual`) ? false : null,
    }
  },
  async driver({ scenario, rows, rank, status, virtualKey }, observe) {
    const failed = scenario.endsWith(`failure`)
    const prod =
      scenario.startsWith(`production`) || scenario === `advice production`
    const processless = scenario === `processless build failure`
    const enabled = !scenario.endsWith(`disabled`)
    const sourceId = `subscription-auto-index`
    const cause = new Error(`Configured BTree build failure`)
    let builds = 0
    class ObservedIndex extends BTreeIndex<number> {
      override build(entries: Parameters<BTreeIndex<number>[`build`]>[0]) {
        builds++
        if (failed) throw cause
        super.build(entries)
      }
    }
    const source = createCollection<SubscriptionIndexRow, number>({
      id: sourceId,
      getKey: ({ id }) => id,
      autoIndex: scenario.startsWith(`eager`) || failed ? `eager` : `off`,
      defaultIndexType: ObservedIndex,
      sync: {
        sync({ begin, write, commit, markReady }) {
          begin()
          for (const row of rows) write({ type: `insert`, value: row })
          commit()
          markReady()
        },
      },
    })
    const suggestions: Array<IndexSuggestion> = []
    configureIndexDevMode({
      enabled,
      collectionSizeThreshold: 1,
      onSuggestion: (suggestion) => suggestions.push(suggestion),
    })
    const warning = vi.spyOn(console, `warn`).mockImplementation(() => {})
    const previousEnvironment = process.env.NODE_ENV
    if (prod) process.env.NODE_ENV = `production`
    let subscription: ReturnType<typeof source.subscribeChanges> | undefined
    await withOracleCleanup(async () => {
      await source.stateWhenReady()
      if (scenario === `eager existing index`)
        source.createIndex((row) => row.status)
      if (scenario === `manual indexed virtual`)
        source.createIndex((row) => row.$key)
      const buildsBeforeSubscription = builds
      const field = eq(new PropRef([`status`]), status)
      const nested = eq(new PropRef([`nested`, `rank`]), rank)
      const virtual = eq(new PropRef([`$key`]), virtualKey)
      const where =
        scenario === `eager unfiltered`
          ? undefined
          : scenario.endsWith(`virtual`)
            ? virtual
            : scenario === `eager conjunction`
              ? and(
                  field,
                  and(nested, eq(new PropRef([`$collectionId`]), sourceId)),
                )
              : scenario === `eager disjunction`
                ? or(field, nested)
                : scenario === `eager unsupported field operator`
                  ? like(new PropRef<string>([`status`]), `status-%`)
                  : scenario === `eager literal`
                    ? new Value(true)
                    : scenario === `eager constant comparison`
                      ? eq(status, status)
                      : field
      const added: ReturnType<typeof source.getIndexMetadata> = []
      source.on(`index:added`, (event) => added.push(event.index))
      const delivered: Array<number> = []
      const processDescriptor = Object.getOwnPropertyDescriptor(
        globalThis,
        `process`,
      )
      try {
        if (processless && !Reflect.deleteProperty(globalThis, `process`))
          throw new Error(`The fixture could not shadow the process global`)
        try {
          subscription = source.subscribeChanges(
            (changes) =>
              delivered.push(...changes.map(({ value }) => value.id)),
            { whereExpression: where, includeInitialState: true },
          )
        } finally {
          if (processless && processDescriptor)
            Object.defineProperty(globalThis, `process`, processDescriptor)
        }
      } catch (error) {
        observe(`subscription admission`, String(error))
        return
      }
      observe(`subscription admission`, `accepted`)
      const pathOf = ({ expression }: (typeof added)[number]) =>
        expression.type === `ref` ? expression.path : []
      const pathList = (indexes: typeof added) =>
        indexes
          .map(pathOf)
          .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
      observe(
        `subscription rows`,
        delivered.sort((a, b) => a - b),
      )
      observe(
        `snapshot rows`,
        source
          .currentStateAsChanges({ where })
          ?.map(({ value }) => value.id)
          .sort((a, b) => a - b),
      )
      observe(`registered paths`, pathList(source.getIndexMetadata()))
      observe(`added paths`, pathList(added))
      observe(
        `ordinary index name`,
        added.find((index) => JSON.stringify(pathOf(index)) === `["status"]`)
          ?.name ?? null,
      )
      observe(`index builds`, builds - buildsBeforeSubscription)
      observe(
        `suggestions`,
        suggestions.map(({ fieldPath, collectionId, collectionSize }) => ({
          path: fieldPath,
          target: collectionId === sourceId,
          size: collectionSize,
        })),
      )
      const warnings = warning.mock.calls
        .map(([message, error]) => ({ text: String(message), error }))
        .filter(
          ({ text, error }) =>
            error === cause ||
            /Failed to create auto-index|TanStack DB warning 215/.test(text),
        )
        .map(({ text, error }) => ({
          diagnostic:
            prod || processless
              ? text.includes(`TanStack DB warning 215`)
              : text.includes(`Failed to create auto-index`),
          target: text.includes(sourceId) && text.includes(`"status"`),
          cause: error === cause,
        }))
      observe(`build warning`, warnings)
      observe(
        `virtual optimization`,
        scenario.endsWith(`virtual`)
          ? source.currentStateAsChanges({ where, optimizedOnly: true }) !==
              undefined
          : null,
      )
      if (source.size === rows.length && subscription.status === `ready`)
        observe(`reach`, scenario)
    }, [
      () => subscription?.unsubscribe(),
      () => source.cleanup(),
      () => warning.mockRestore(),
      () => {
        if (previousEnvironment === undefined) delete process.env.NODE_ENV
        else process.env.NODE_ENV = previousEnvironment
      },
    ])
  },
  check({ scenario, required }, trace, expected) {
    for (const [checkpoint, wanted] of [
      [`subscription admission`, `accepted`],
      [`reach`, required ?? scenario],
      [`subscription rows`, expected.rows],
      [`snapshot rows`, expected.rows],
      [`registered paths`, expected.paths],
      [`added paths`, expected.added],
      [`ordinary index name`, expected.ordinaryName],
      [`index builds`, expected.builds],
      [`suggestions`, expected.suggestions],
      [`build warning`, expected.warnings],
      [`virtual optimization`, expected.virtualOptimization],
    ] as const) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(wanted))
        return violation(
          checkpoint,
          `The filtered Collection read disagreed with index eligibility or failure recovery.`,
          subscriptionIndexLaw,
          { actual, expected: wanted },
        )
    }
    return pass
  },
  calibrations: subscriptionIndexScenarios.map((scenario) => ({
    name: `${scenario}: rejects missing subscription reach`,
    law: subscriptionIndexLaw,
    history: { constructed: `${scenario}/0` },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

// A size suggestion is useful only when the queried field lacks an index and
// the Collection will not create one automatically.
function expectedSuggestions(
  mode: `off` | `eager` | undefined,
  size: number,
  index: `none` | `url` | `id`,
  enabled: boolean,
): number {
  return enabled && size > 1000 && mode !== `eager` && index !== `url` ? 1 : 0
}

// The check: a size suggestion appears exactly when the model predicts one, and
// names the Collection, the queried field, and its size.
function expectSizeSuggestionOutcome(
  sizeSuggestions: ReadonlyArray<IndexSuggestion>,
  expected: number,
  collectionId: string,
  size: number,
): void {
  expect(sizeSuggestions).toHaveLength(expected)
  if (expected) {
    expect(sizeSuggestions[0]).toMatchObject({
      collectionId,
      fieldPath: [`url`],
      collectionSize: size,
    })
  }
}

// The model: an eager or indexed field leaves one index; otherwise none.
function expectedIndexCount(
  mode: `off` | `eager` | undefined,
  index: `none` | `url` | `id`,
): number {
  return mode === `eager` || index !== `none` ? 1 : 0
}

const indexSuggestionAuthority = `The index dev-mode suggestion and bounded orderBy fallback-warning contracts in src/indexes/index-registry.ts and src/query/compiler/order-by.ts, as modelled above`

type SizeScenario = {
  mode: `off` | `eager` | undefined
  size: number
  index: `none` | `url` | `id`
  enabled: boolean
}

describe(`collection-size index suggestions`, () => {
  const sizeScenarios: ReadonlyArray<SizeScenario> = [
    { mode: `off`, size: 1101, index: `none`, enabled: true },
    { mode: undefined, size: 1101, index: `none`, enabled: true },
    { mode: `off`, size: 1000, index: `none`, enabled: true },
    // The first row above the threshold rejects a misplaced >1,001 cut.
    { mode: `off`, size: 1001, index: `none`, enabled: true },
    { mode: `off`, size: 1101, index: `url`, enabled: true },
    { mode: `off`, size: 1101, index: `id`, enabled: true },
    { mode: `eager`, size: 1101, index: `none`, enabled: true },
    { mode: `off`, size: 1101, index: `none`, enabled: false },
  ]
  const runSizeScenario = async (scenario: SizeScenario) => {
    const suggestions: Array<IndexSuggestion> = []
    configureIndexDevMode({
      enabled: scenario.enabled,
      collectionSizeThreshold: 1000,
      slowQueryThresholdMs: Number.MAX_VALUE,
      onSuggestion: (suggestion) => suggestions.push(suggestion),
    })

    const rows = Array.from({ length: scenario.size }, (_, id): Row => ({
      id,
      url: `url-${id}`,
    }))
    const source = createCollection(
      mockSyncCollectionOptions<Row>({
        id: `suggestion-${scenario.mode}-${scenario.size}-${scenario.index}`,
        getKey: (row) => row.id,
        initialData: rows,
        autoIndex: scenario.mode,
        defaultIndexType: BasicIndex,
      }),
    )
    await source.stateWhenReady()
    if (scenario.index === `url`) source.createIndex((row) => row.url)
    if (scenario.index === `id`) source.createIndex((row) => row.id)

    const query = createLiveQueryCollection({
      startSync: true,
      query: (q) =>
        q.from({ row: source }).where(({ row }) => eq(row.url, `url-7`)),
    })

    let primaryFailure: { error: unknown } | undefined
    try {
      await query.stateWhenReady()
      const publishedIds = query.toArray.map((row) => row.id)
      oracleAssertion(`filtered publication`, () =>
        expect(publishedIds).toEqual([7]),
      )
      const sizeSuggestions = suggestions.filter(
        (suggestion) => suggestion.type === `collection-size`,
      )
      const expected = expectedSuggestions(
        scenario.mode,
        scenario.size,
        scenario.index,
        scenario.enabled,
      )
      oracleAssertion(`collection-size advice`, () =>
        expectSizeSuggestionOutcome(
          sizeSuggestions,
          expected,
          source.id,
          scenario.size,
        ),
      )
      expect(source.indexes.size).toBe(
        expectedIndexCount(scenario.mode, scenario.index),
      )
    } catch (error) {
      primaryFailure = { error }
    }

    const cleanupFailures: Array<unknown> = []
    try {
      await query.cleanup()
    } catch (error) {
      cleanupFailures.push(error)
    }
    try {
      await source.cleanup()
    } catch (error) {
      cleanupFailures.push(error)
    }
    if (primaryFailure && cleanupFailures.length > 0) {
      throw new AggregateError(
        [primaryFailure.error, ...cleanupFailures],
        `Index suggestion check and cleanup failed`,
        { cause: primaryFailure.error },
      )
    }
    if (primaryFailure) throw primaryFailure.error
    if (cleanupFailures.length > 0) {
      throw new AggregateError(
        cleanupFailures,
        `Index suggestion cleanup failed`,
      )
    }
  }
  // What this oracle owns: the collection-size suggestion and the
  // ordered-index fallback warning, by this file's scenarios.
  oracleProperty({
    id: `index-suggestion.collection-size`,
    law: {
      statement: `A collection-size suggestion is emitted exactly when advice is enabled, the source exceeds the threshold, the queried field lacks an index, and the Collection will not create one automatically.`,
      authority: indexSuggestionAuthority,
      limits: `The eight fixed mode, size, index and advice scenarios at a 1,000-row threshold.`,
    },
    owns: [
      `src/indexes/index-registry.ts#checkCollectionSizeForIndex`,
      `src/query/compiler/order-by.ts#warnOrderIndexFallback`,
    ],
    histories: sizeScenarios,
    label: (scenario) =>
      `${scenario.mode}, ${scenario.size} rows, index=${scenario.index}, advice=${scenario.enabled}`,
    resolve: (scenario) => ({ scenario }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `index-suggestion.collection-size`,
        plan,
        observe,
        () => runSizeScenario(plan.scenario),
      ),
    check: forwardAssertionJudgment,
  })
})

/**
 * The compiler supplies the ordered loader with the portion of the window
 * that still needs acquisition. A settled provider boundary covers the
 * window rows that sort at or before it, including an equal leading term.
 * The reference sorts the authored input anew and slices its window.
 */
const boundaryOrderStates = [
  `boundary before the window end`,
  `boundary at the window end`,
] as const
const boundaryOrderHistory = fc.record({
  state: fc.constantFrom(...boundaryOrderStates),
  direction: fc.constantFrom(`asc` as const, `desc` as const),
  width: fc.integer({ min: 2, max: 4 }),
  origin: fc.integer({ min: -10, max: 10 }),
  gap: fc.integer({ min: 1, max: 5 }),
  pick: fc.integer({ min: 0, max: 3 }),
})
type BoundaryOrderHistory = ReturnType<
  typeof boundaryOrderHistory.generate
>[`value`]
const boundaryOrderLaw = `An indexed finite window owes acquisition for the rows missing from its settled provider prefix. A window row at the settled boundary already belongs to that prefix.`

oracleProperty({
  id: `index-suggestion.ordered-settled-boundary`,
  law: {
    statement: boundaryOrderLaw,
    authority: `Live-query ARCHITECTURE.md, Ordered requests, continuation, and recovery, including the rule that a finite indexed window is proven up to the settled boundary.`,
    limits: `One direct indexed source ordered by a numeric field, both directions, zero offset and widths two through four. This judges the compiler's count consumed by the ordered loader. Provider request scheduling, ties between distinct rows, and invalidated coverage remain outside this witness.`,
  },
  owns: [`src/query/compiler/order-by.ts#processOrderBy`],
  histories: {
    arbitrary: boundaryOrderHistory,
    runs: 30,
    fixedSeeds: [2326],
    states: boundaryOrderStates,
    constructed: boundaryOrderStates.map((state) => ({
      name: state,
      enters: [state],
      build: (sample: BoundaryOrderHistory) => ({ ...sample, state }),
    })),
  },
  resolve({ state, direction, width, origin, gap, pick }) {
    const rows = Array.from({ length: width + 2 }, (_, id) => ({
      id,
      rank: origin + id * gap,
    }))
    const first = direction === `asc` ? 0 : rows.length - 1
    const step = direction === `asc` ? 1 : -1
    const position =
      state === `boundary before the window end`
        ? pick % (width - 1)
        : width - 1
    const boundary = rows[first + step * position]!
    return { state, direction, width, rows, boundary }
  },
  model({ direction, width, rows, boundary }) {
    const compare = (a: number, b: number) =>
      direction === `asc` ? a - b : b - a
    const window = [...rows]
      .sort((a, b) => compare(a.rank, b.rank))
      .slice(0, width)
    return (
      width -
      window.filter(({ rank }) => compare(rank, boundary.rank) <= 0).length
    )
  },
  async driver({ state, direction, width, rows, boundary }, observe) {
    const source = createCollection(
      mockSyncCollectionOptions<{ id: number; rank: number }>({
        id: `ordered-settled-boundary-source`,
        getKey: ({ id }) => id,
        initialData: rows,
      }),
    )
    await withOracleCleanup(async () => {
      await source.preload()
      source.createIndex(({ rank }) => rank, {
        indexType: BTreeIndex,
      })
      const graph = new D2()
      const input = graph.newInput<[number, { id: number; rank: number }]>()
      const query = getQueryIR(
        new Query()
          .from({ root: source })
          .orderBy(({ root }) => root.rank, direction)
          .limit(width),
      )
      const sourceOrder: Record<string, OrderByOptimizationInfo> = {}
      const { pipeline } = compileQuery(
        query,
        { root: input },
        { [source.id]: source },
        {},
        {},
        new Set(),
        sourceOrder,
        () => {},
      )
      pipeline.pipe(graphOutput(() => {}))
      graph.finalize()
      input.sendData(
        new MultiSet(source.toArray.map((row) => [[row.id, row], 1])),
      )
      graph.run()
      const info =
        query.from.type === `collectionRef`
          ? sourceOrder[query.from.sourceId]
          : undefined
      if (info?.index && info.dataNeeded) observe(`reach`, state)
      observe(`remaining ordered demand`, info?.dataNeeded?.(boundary))
    }, [() => source.cleanup()])
  },
  check(_plan, trace, expected) {
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `remaining ordered demand`,
    )?.value
    return actual === expected
      ? pass
      : violation(
          `remaining ordered demand`,
          `The settled boundary left ${String(actual)} rows to acquire, expected ${expected}.`,
          boundaryOrderLaw,
        )
  },
  calibrations: [
    {
      name: `an equal boundary row is counted as missing`,
      law: boundaryOrderLaw,
      history: { constructed: `boundary before the window end` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `remaining ordered demand` &&
          typeof entry.value === `number`
            ? { ...entry, value: entry.value + 1 }
            : entry,
        ),
    },
  ],
})

/** A whole source object has a reference order in the query. A BTree that
 * stores source-row identities cannot establish the order of published row
 * identities. An empty-string field is an ordinary field and can serve a
 * numeric ordered prefix. The receiver makes the two paths distinguishable
 * at compilation and observes the named path in an adapter prefix request.
 * The adapter can supply that prefix even when the local reader scans.
 * A one-row root case avoids predicting an order among references. */
const orderingStates = [
  `whole row automatic`,
  `whole row explicit`,
  `whole row absent`,
  `empty field automatic`,
  `empty field explicit`,
  `empty field absent`,
  `dotted field absent`,
  `nested field absent`,
  `escaped field absent`,
] as const
type OrderingHistory = {
  state: (typeof orderingStates)[number]
  rank: number
  gap: number
  direction: `asc` | `desc`
}
type OrderingRow = {
  id: number
  named: { rank: number }
  [field: string]: unknown
}
const requiredOrderingState = new WeakMap<OrderingHistory, string>()
const orderedPathLaw = `A bounded whole-row order uses published row identities without advising a stored-row index. A named numeric field is eligible for ordered indexing, and manual index advice must select the authored field.`

oracleProperty({
  id: `index-suggestion.ordered-path-eligibility`,
  law: {
    statement: orderedPathLaw,
    authority: `The live-query guide's orderBy and limit contracts, the live-query architecture's Identity and Physical planning and work sections, and the existing bounded ordering diagnostic contract.`,
    limits: `One prepopulated on-demand source, one whole-row object or two distinct numeric ranks, one orderBy term, asc/desc and limit one. Named fields include empty, literal dotted and escaped names and a two-segment path. Observes compiler enrollment, index advice, bounded adapter acquisition and the public prefix at preload.`,
  },
  owns: [
    `src/query/compiler/order-by.ts#processOrderBy`,
    `src/query/compiler/order-by.ts#warnOrderIndexFallback`,
    `src/indexes/auto-index.ts#ensureIndexForField`,
    `src/utils/index-optimization.ts#findIndexForField`,
    `src/utils/index-advice.ts#formatIndexSelector`,
  ],
  histories: {
    arbitrary: fc.record({
      state: fc.constantFrom(...orderingStates),
      rank: fc.integer({ min: -50, max: 50 }),
      gap: fc.integer({ min: 1, max: 20 }),
      direction: fc.constantFrom(`asc` as const, `desc` as const),
    }),
    runs: 12,
    fixedSeeds: [2326],
    states: orderingStates,
    constructed: orderingStates.flatMap((state) =>
      Array.from({ length: 5 }, (_, index) => ({
        name: `${state}/${index}`,
        enters: [state],
        build(sample: OrderingHistory) {
          const history = { ...sample, state }
          requiredOrderingState.set(history, state)
          return history
        },
      })),
    ),
  },
  resolve(history) {
    const nested = history.state === `nested field absent`
    const field = history.state.startsWith(`empty field`)
      ? ``
      : nested || history.state === `dotted field absent`
        ? `named.rank`
        : history.state === `escaped field absent`
          ? `quote"slash\\${history.rank}`
          : undefined
    const row = (id: number, value: number): OrderingRow => ({
      id,
      [field ?? `rank`]: nested ? value + 100 : value,
      // Dotted and nested accesses have distinct values in both directions.
      named: { rank: nested ? value : value + 100 },
    })
    const rows = [row(2, history.rank + history.gap)]
    if (field !== undefined) rows.push(row(1, history.rank))
    return {
      ...history,
      field,
      nested,
      rows,
      required: requiredOrderingState.get(history),
    }
  },
  model({ state, field, nested, rows, direction }) {
    const value = (row: OrderingRow) =>
      nested
        ? row.named.rank
        : Number(field === undefined ? undefined : row[field])
    const ordered =
      field === undefined
        ? rows
        : [...rows].sort((left, right) => {
            const difference = value(left) - value(right)
            return direction === `asc` ? difference : -difference
          })
    const indexAdvice = field !== undefined && state.endsWith(`absent`)
    return {
      prefix: ordered.slice(0, 1).map(({ id }) => id),
      automaticIndex: field !== undefined && state.endsWith(`automatic`),
      boundedFieldRequest: field !== undefined,
      indexAdvice,
      manualSelection:
        field !== undefined && indexAdvice
          ? JSON.stringify(rows.map(value))
          : null,
    }
  },
  async driver({ state, field, nested, rows, direction }, observe) {
    const requests: Array<LoadSubsetOptions> = []
    const source = createCollection<OrderingRow>({
      id: `ordered-path-eligibility`,
      getKey: ({ id }) => id,
      autoIndex: state.endsWith(`automatic`) ? `eager` : `off`,
      defaultIndexType: BTreeIndex,
      syncMode: `on-demand`,
      startSync: true,
      sync: {
        sync({ begin, write, commit, markReady }) {
          begin()
          for (const row of rows) write({ type: `insert`, value: row })
          commit()
          markReady()
          return {
            loadSubset(request) {
              requests.push(request)
              return true
            },
          }
        },
      },
    })
    const orderPath =
      field === undefined ? [] : nested ? [`named`, `rank`] : [field]
    const registered = () =>
      source
        .getIndexMetadata()
        .filter(
          ({ expression }) =>
            expression.type === `ref` &&
            expression.path.length === orderPath.length &&
            expression.path.every((segment, i) => segment === orderPath[i]),
        ).length
    const warning = vi.spyOn(console, `warn`).mockImplementation(() => {})
    const construct = () =>
      createLiveQueryCollection((q) =>
        q
          .from({ row: source })
          .orderBy(
            ({ row }) =>
              nested ? row.named.rank : field === undefined ? row : row[field],
            direction,
          )
          .limit(1),
      )
    let live: ReturnType<typeof construct> | undefined
    await withOracleCleanup(async () => {
      await source.stateWhenReady()
      const explicit = state.endsWith(`explicit`)
      if (explicit)
        source.createIndex((row) => (field === undefined ? row : row[field]))
      const before = registered()
      live = construct()
      observe(`automatic index`, registered() > before)
      await live.preload()
      observe(
        `prefix`,
        live.toArray.map(({ id }) => id),
      )
      observe(
        `bounded field request`,
        requests.some(({ orderBy, limit }) => {
          const expression = orderBy?.[0]?.expression
          return (
            limit === 1 &&
            expression?.type === `ref` &&
            orderPath.length > 0 &&
            expression.path.length === orderPath.length &&
            expression.path.every(
              (segment, index) => segment === orderPath[index],
            )
          )
        }),
      )
      const advice = warning.mock.calls
        .map(([message]) => String(message))
        .filter(
          (message) =>
            message.includes(`[${source.id}]`) &&
            message.includes(`orderBy with limit`) &&
            /requires an index|createIndex|Use an index/.test(message),
        )
      observe(`index advice`, { offered: advice.length > 0, messages: advice })
      observe(
        `manual selector`,
        advice.map((message) => selectWithSuggestedIndex(message, rows)),
      )
      if (
        source.size === rows.length &&
        before === Number(explicit) &&
        requests.length > 0
      )
        observe(`reach`, state)
    }, [
      () => live?.cleanup(),
      () => source.cleanup(),
      () => warning.mockRestore(),
    ])
  },
  check({ state, required }, trace, expected) {
    const read = (checkpoint: string) =>
      trace.find((entry) => entry.checkpoint === checkpoint)?.value
    const advice = read(`index advice`) as { offered: boolean } | undefined
    for (const [checkpoint, actual, wanted] of [
      [`reach`, read(`reach`), required ?? state],
      [`prefix`, read(`prefix`), expected.prefix],
      [`automatic index`, read(`automatic index`), expected.automaticIndex],
      [`index advice`, advice?.offered, expected.indexAdvice],
      [
        `bounded field request`,
        read(`bounded field request`),
        expected.boundedFieldRequest,
      ],
    ] as const) {
      if (JSON.stringify(actual) !== JSON.stringify(wanted))
        return violation(
          checkpoint,
          `The ordered read disagreed with field-path eligibility.`,
          orderedPathLaw,
          {
            actual: checkpoint === `index advice` ? advice : actual,
            expected: wanted,
          },
        )
    }
    const selections = read(`manual selector`) as
      ReadonlyArray<IndexAdviceSelection> | undefined
    if (
      expected.manualSelection !== null &&
      !selections?.some(
        ({ selection }) => selection === expected.manualSelection,
      )
    )
      return violation(
        `manual selector`,
        `The suggested index does not select the authored field.`,
        orderedPathLaw,
        {
          actual: { advice, selections },
          expected: expected.manualSelection,
        },
      )
    return pass
  },
  calibrations: [
    ...orderingStates.map((state) => ({
      name: `${state}: rejects missing ordered reach`,
      law: orderedPathLaw,
      history: { constructed: `${state}/0` },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
    {
      name: `rejects a selector that does not read the authored field`,
      law: orderedPathLaw,
      history: { constructed: `dotted field absent/0` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `manual selector`
            ? { ...entry, value: [{ failure: `Wrong selector` }] }
            : entry,
        ),
    },
  ],
})

/** Computed order terms are evaluated locally. A projected reference can
 * name a computation without naming a source field. Equal direct terms still
 * form a valid bounded order, with freedom to choose any tied row. */
const boundedOrderShapes = [
  `computed leading term`,
  `projected computed leading reference`,
  `computed trailing term`,
  `projected computed trailing reference`,
  `equal direct terms`,
] as const
const boundedOrderReceivers = [`collection`, `effect`] as const
const boundedOrderStates = boundedOrderShapes.flatMap((shape) =>
  boundedOrderReceivers.map((receiver) => ({
    shape,
    receiver,
    state: `${shape}/${receiver}`,
  })),
)
type BoundedOrderHistory = {
  shape: (typeof boundedOrderShapes)[number]
  receiver: (typeof boundedOrderReceivers)[number]
  rank: number
  gap: number
}
const boundedOrderLaw = `A bounded query evaluates its complete authored order. A computed term cannot establish a provider prefix, and a tie remains valid.`
const requiredBoundedOrder = new WeakMap<BoundedOrderHistory, string>()
const boundedOrderConstructions = boundedOrderStates.flatMap(
  ({ shape, receiver, state }) =>
    Array.from({ length: 5 }, (_, index) => ({
      name: `${state}/${index}`,
      enters: [state],
      build(sample: BoundedOrderHistory) {
        const history = { ...sample, shape, receiver }
        requiredBoundedOrder.set(history, state)
        return history
      },
    })),
)

oracleProperty({
  id: `index-suggestion.bounded-order-shapes`,
  law: {
    statement: boundedOrderLaw,
    authority: `The live-query guide's computed ORDER BY and limit contracts and ARCHITECTURE, Ordered requests, continuation, and recovery.`,
    limits: `One controlled on-demand source through a Collection and an Effect. A computed numeric order term is authored directly or through a subquery projection, first or after a tying field. The direct-field control has a tie in both terms.`,
  },
  owns: [
    `src/query/compiler/order-by.ts#processOrderBy`,
    `src/query/live/utils.ts#computeSubscriptionOrderByHints`,
  ],
  histories: {
    arbitrary: fc.record({
      shape: fc.constantFrom(...boundedOrderShapes),
      receiver: fc.constantFrom(...boundedOrderReceivers),
      rank: fc.integer({ min: -30, max: 30 }),
      gap: fc.integer({ min: 1, max: 20 }),
    }),
    runs: 12,
    fixedSeeds: [2326],
    states: boundedOrderStates.map(({ state }) => state),
    constructed: boundedOrderConstructions,
  },
  resolve(history) {
    return {
      ...history,
      requiredShape:
        requiredBoundedOrder.get(history) ??
        `${history.shape}/${history.receiver}`,
    }
  },
  model({ shape, rank, gap }) {
    return {
      ranks: [shape === `equal direct terms` ? rank : rank + gap],
      storedOrder:
        shape === `equal direct terms` ? [[`level`], [`rank`]] : undefined,
    }
  },
  async driver({ shape, receiver, rank, gap }, observe) {
    const rows = [
      { id: 1, level: 0, rank },
      { id: 2, level: 0, rank },
      { id: 3, level: 0, rank: rank + gap },
    ]
    const requests: Array<LoadSubsetOptions> = []
    const source = createCollection({
      getKey: (row: (typeof rows)[number]) => row.id,
      autoIndex: `off`,
      syncMode: `on-demand`,
      startSync: true,
      sync: {
        sync({ begin, write, commit, markReady }) {
          begin()
          for (const row of rows) write({ type: `insert`, value: row })
          commit()
          markReady()
          return {
            loadSubset(request) {
              requests.push(request)
              return true
            },
          }
        },
      },
    })
    const warning = vi.spyOn(console, `warn`).mockImplementation(() => {})
    const projected = new Query().from({ item: source }).select(({ item }) => ({
      level: item.level,
      rank: item.rank,
      reversed: subtract(0, item.rank),
    }))
    const author = (q: InitialQueryBuilder) => {
      if (shape.startsWith(`projected`)) {
        const from = q.from({ item: projected })
        const order = shape.includes(`trailing`)
          ? from.orderBy(({ item }) => item.level)
          : from
        return order
          .orderBy(({ item }) => item.reversed)
          .limit(1)
          .select(({ item }) => ({ rank: item.rank }))
      }
      const from = q.from({ item: source })
      const order =
        shape === `computed leading term`
          ? from
          : from.orderBy(({ item }) => item.level)
      return order
        .orderBy(({ item }) =>
          shape === `equal direct terms` ? item.rank : subtract(0, item.rank),
        )
        .limit(1)
        .select(({ item }) => ({ rank: item.rank }))
    }
    const construct = () => createLiveQueryCollection(author)
    let live: ReturnType<typeof construct> | undefined
    let effect: ReturnType<typeof createEffect> | undefined
    const effectObservation: {
      failure?: Error
      rows: Map<string | number, number>
    } = { rows: new Map() }
    await withOracleCleanup(async () => {
      const ir = getQueryIR(author(new Query()))
      const projectedOrder = shape.startsWith(`projected`)
      const directTerms = shape === `equal direct terms`
      const computedLead =
        shape === `computed leading term` ||
        shape === `projected computed leading reference`
      const terms = ir.orderBy ?? []
      if (
        ir.limit === 1 &&
        terms.length === (computedLead ? 1 : 2) &&
        (ir.from.type === `queryRef`) === projectedOrder &&
        terms.at(-1)?.expression.type ===
          (directTerms || projectedOrder ? `ref` : `func`) &&
        (!projectedOrder ||
          (ir.from.type === `queryRef` &&
            ir.from.query.select?.reversed?.type === `func`))
      )
        observe(`reach`, `${shape}/${receiver}`)
      try {
        if (receiver === `collection`) {
          live = construct()
          await live.preload()
        } else {
          effect = createEffect<{ rank: number }>({
            query: author,
            onBatch(events) {
              for (const event of events) {
                if (event.type === `exit`)
                  effectObservation.rows.delete(event.key)
                else effectObservation.rows.set(event.key, event.value.rank)
              }
            },
            onSourceError(error) {
              effectObservation.failure = error
            },
          })
          await flushPromises()
        }
      } catch (error) {
        observe(`result`, {
          error: error instanceof Error ? error.message : String(error),
        })
        return
      }
      if (effectObservation.failure) {
        observe(`result`, { error: effectObservation.failure.message })
        return
      }
      observe(`result`, {
        ranks: live?.toArray.map(({ rank: value }) => value) ?? [
          ...effectObservation.rows.values(),
        ],
        requests: requests.map(({ limit, offset, cursor, orderBy }) => ({
          limit,
          offset,
          cursor: cursor !== undefined,
          order: orderBy?.map(({ expression }) =>
            expression.type === `ref` ? expression.path : expression.type,
          ),
        })),
      })
    }, [
      () => live?.cleanup(),
      () => effect?.dispose(),
      () => source.cleanup(),
      () => warning.mockRestore(),
    ])
  },
  check({ requiredShape }, trace, expected) {
    const actual = trace.find(({ checkpoint }) => checkpoint === `result`)
      ?.value as
      | {
          ranks: Array<number>
          requests?: Array<{
            limit?: number
            offset?: number
            cursor: boolean
            order?: Array<Array<string> | string>
          }>
        }
      | undefined
    const requests = actual?.requests
    const permitted = requests?.every(
      ({ limit, offset, cursor, order }) =>
        (limit === undefined &&
          (offset ?? 0) === 0 &&
          !cursor &&
          (order?.length ?? 0) === 0) ||
        (expected.storedOrder !== undefined &&
          JSON.stringify(order) === JSON.stringify(expected.storedOrder)),
    )
    if (
      !requests?.length ||
      !permitted ||
      JSON.stringify(actual?.ranks) !== JSON.stringify(expected.ranks)
    )
      return violation(
        `bounded order result`,
        `The public prefix or provider request disagreed with the authored order.`,
        boundedOrderLaw,
        { expected, actual },
      )
    if (
      !trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `reach` && value === requiredShape,
      )
    )
      return violation(
        `ordered form`,
        `The required authored order did not reach the receiver.`,
        boundedOrderLaw,
      )
    return pass
  },
  calibrations: boundedOrderConstructions.map(({ name }) => ({
    name: `${name}: rejects a missing authored order`,
    law: boundedOrderLaw,
    history: { constructed: name },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/** The leading order reference belongs to a lexical source, even when its
 * path names a whole row and two aliases share a physical Collection. */
const orderedBindingStates = [`from whole row`, `joined whole row`] as const
type OrderedBindingHistory = {
  state: (typeof orderedBindingStates)[number]
  suffix: number
}
const orderedBindingLaw = `The physical ordering plan names the lexical source of the authored leading reference.`
const requiredOrderBinding = new WeakMap<
  OrderedBindingHistory,
  OrderedBindingHistory[`state`]
>()
const orderedBindingConstructions = orderedBindingStates.flatMap((state) =>
  Array.from({ length: 5 }, (_, index) => ({
    name: `${state}/${index}`,
    enters: [state],
    build(sample: OrderedBindingHistory) {
      const history = { ...sample, state }
      requiredOrderBinding.set(history, state)
      return history
    },
  })),
)

oracleProperty({
  id: `index-suggestion.ordered-source-binding`,
  law: {
    statement: orderedBindingLaw,
    authority: `Live-query ARCHITECTURE.md's lexical source identity and ordered acquisition rules, and the exported compiler's OrderByOptimizationInfo source metadata.`,
    limits: `Exported compileQuery. A FROM alias and one joined alias share one Collection. The leading reference names the root or joined whole row. The comparison judges the compiler's source metadata.`,
  },
  owns: [`src/query/compiler/order-by.ts#processOrderBy`],
  histories: {
    arbitrary: fc.record({
      state: fc.constantFrom(...orderedBindingStates),
      suffix: fc.integer({ min: 1, max: 10 }),
    }),
    runs: 12,
    fixedSeeds: [2326],
    states: orderedBindingStates,
    constructed: orderedBindingConstructions,
  },
  resolve(history) {
    return {
      ...history,
      requiredState: requiredOrderBinding.get(history) ?? history.state,
    }
  },
  model({ state, suffix }) {
    return {
      alias: state === `from whole row` ? `root${suffix}` : `joined${suffix}`,
      owned: true,
    }
  },
  async driver({ state, suffix }, observe) {
    const root = `root${suffix}`
    const joined = `joined${suffix}`
    const source = createCollection(
      mockSyncCollectionOptions<{ id: number }>({
        id: `bound-order-shared-source`,
        getKey: ({ id }) => id,
        initialData: [],
        autoIndex: `off`,
      }),
    )
    const graph = new D2()
    const sourceOrder: Record<string, OrderByOptimizationInfo> = {}
    const query = getQueryIR(
      new Query()
        .from({ [root]: source })
        .join({ [joined]: source }, (refs) =>
          eq(refs[root]!.id, refs[joined]!.id),
        )
        .orderBy((refs) => refs[state === `from whole row` ? root : joined])
        .limit(1),
    )
    const reference = query.orderBy?.[0]?.expression
    const target =
      state === `from whole row` ? query.from : query.join?.[0]?.from
    const warning = vi.spyOn(console, `warn`).mockImplementation(() => {})
    await withOracleCleanup(() => {
      if (
        reference?.type === `ref` &&
        reference.path.length === 1 &&
        target?.type === `collectionRef` &&
        reference.path[0] === target.alias
      )
        observe(`reach`, state)
      try {
        compileQuery(
          query,
          {
            [root]: graph.newInput<[number, { id: number }]>(),
            [joined]: graph.newInput<[number, { id: number }]>(),
          },
          { [source.id]: source },
          {},
          {},
          new Set(),
          sourceOrder,
          () => {},
        )
      } catch (error) {
        observe(`binding`, {
          error: error instanceof Error ? error.message : String(error),
        })
        return
      }
      observe(
        `binding`,
        Object.entries(sourceOrder).map(([key, info]) => ({
          alias: info.alias,
          owned:
            target?.type === `collectionRef` &&
            key === target.sourceId &&
            info.sourceId === target.sourceId,
        })),
      )
    }, [() => source.cleanup(), () => warning.mockRestore()])
  },
  check({ requiredState }, trace, expected) {
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `binding`,
    )?.value
    if (
      JSON.stringify(actual) !== `[]` &&
      JSON.stringify(actual) !== JSON.stringify([expected])
    )
      return violation(
        `ordered source binding`,
        `The bounded order was attributed to the wrong lexical source.`,
        orderedBindingLaw,
        { actual, expected },
      )
    if (
      !trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `reach` && value === requiredState,
      )
    )
      return violation(
        `whole-row reference`,
        `The history omitted its authored lexical reference.`,
        orderedBindingLaw,
      )
    return pass
  },
  calibrations: orderedBindingConstructions.map(({ name }) => ({
    name: `${name}: rejects missing binding reach`,
    law: orderedBindingLaw,
    history: { constructed: name },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/** An index created for a joined order belongs to the Collection that supplies
 * the term. A plain QueryRef exposes the same source row under a new alias. */
type JoinedOrderIndexHistory = {
  receiver: `collection` | `effect`
  projected: boolean
  base: number
  gap: number
  direction: `asc` | `desc`
}
const joinedOrderIndexStates = ([`collection`, `effect`] as const).flatMap(
  (receiver) =>
    [false, true].map((projected) => ({
      receiver,
      projected,
      state: `${receiver}/${projected ? `query reference` : `direct`}`,
    })),
)
const requiredJoinedOrderIndex = new WeakMap<JoinedOrderIndexHistory, string>()
const joinedOrderIndexConstructions = joinedOrderIndexStates.flatMap(
  ({ receiver, projected, state }) =>
    Array.from({ length: 5 }, (_, index) => ({
      name: `${state}/${index}`,
      enters: [state],
      build(sample: JoinedOrderIndexHistory) {
        const history = { ...sample, receiver, projected }
        requiredJoinedOrderIndex.set(history, state)
        return history
      },
    })),
)
const joinedOrderIndexLaw = `A resolved order term identifies the Collection, source ID and path of its lexical binding. An ordered query can acquire all source rows. If planning adds an index, the index belongs to the term's Collection.`

oracleProperty({
  id: `index-suggestion.joined-order-index-owner`,
  law: {
    statement: joinedOrderIndexLaw,
    authority: `Live-query ARCHITECTURE.md, Identity and ordered requests; the exported IR.followRef contract and CollectionConfig.autoIndex's stored-field scope.`,
    limits: `One bounded LEFT JOIN through a live-query Collection and Effect. Two eager Collections share field names and have different rank values. The joined source is direct or exposed by a plain QueryRef. Observes the exported reference resolution, then published membership and rank indexes at initial readiness.`,
  },
  owns: [
    `src/query/ir.ts#followRef`,
    `src/query/compiler/order-by.ts#processOrderBy`,
  ],
  histories: {
    arbitrary: fc.record({
      receiver: fc.constantFrom(`collection` as const, `effect` as const),
      projected: fc.boolean(),
      base: fc.integer({ min: -20, max: 20 }),
      gap: fc.integer({ min: 1, max: 20 }),
      direction: fc.constantFrom(`asc` as const, `desc` as const),
    }),
    runs: 12,
    fixedSeeds: [2326],
    states: joinedOrderIndexStates.map(({ state }) => state),
    constructed: joinedOrderIndexConstructions,
  },
  resolve(history) {
    return {
      ...history,
      required:
        requiredJoinedOrderIndex.get(history) ??
        `${history.receiver}/${history.projected ? `query reference` : `direct`}`,
    }
  },
  model({ direction, projected }) {
    // The peer's row 2 has the lower rank. Neither authored order reads rank
    // from the root, so the root owes no automatic rank index.
    const reference = {
      ownsCollection: true,
      ownsId: true,
      alias: projected ? `stored` : `peer`,
      path: [`rank`],
    }
    return {
      ids: [direction === `asc` ? 2 : 1],
      rootHasRankIndex: false,
      reference,
      implicitReference: reference,
      stackedReference: { ...reference, alias: `stored` },
      missingReference: true,
      copiedRecordResolves: false,
      unboundDescriptor: `unresolved`,
      unionResult: `unresolved`,
    }
  },
  async driver({ receiver, projected, base, gap, direction }, observe) {
    const makeSource = (
      id: string,
      rows: Array<{ id: number; rank: number }>,
    ) =>
      createCollection(
        mockSyncCollectionOptions({
          id,
          getKey: ({ id: key }) => key,
          autoIndex: `eager`,
          defaultIndexType: BasicIndex,
          initialData: rows,
        }),
      )
    const rootSource = makeSource(`ordered-index-root`, [
      { id: 1, rank: base },
      { id: 2, rank: base + gap },
    ])
    const peerSource = makeSource(`ordered-index-peer`, [
      { id: 1, rank: base + gap },
      { id: 2, rank: base },
    ])
    const author = (q: InitialQueryBuilder) => {
      if (projected)
        return q
          .from({ root: rootSource })
          .leftJoin(
            { peer: new Query().from({ stored: peerSource }) },
            ({ root, peer }) => eq(root.id, peer.id),
          )
          .orderBy(({ peer }) => peer.rank, direction)
          .limit(1)
          .select(({ root }) => ({ id: root.id }))
      return q
        .from({ root: rootSource })
        .leftJoin({ peer: peerSource }, ({ root, peer }) =>
          eq(root.id, peer.id),
        )
        .orderBy(({ peer }) => peer.rank, direction)
        .limit(1)
        .select(({ root }) => ({ id: root.id }))
    }
    const construct = () => createLiveQueryCollection(author)
    let live: ReturnType<typeof construct> | undefined
    let effect: ReturnType<typeof createEffect> | undefined
    const effectIds = new Set<number>()
    const warning = vi.spyOn(console, `warn`).mockImplementation(() => {})
    await withOracleCleanup(async () => {
      if (receiver === `collection`) {
        live = construct()
        await live.preload()
      } else {
        effect = createEffect<{ id: number }>({
          query: author,
          onBatch(events) {
            for (const event of events) {
              if (event.type === `exit`) effectIds.delete(event.value.id)
              else effectIds.add(event.value.id)
            }
          },
        })
        await flushPromises()
      }
      const query = getQueryIR(author(new Query()))
      const joined = query.join?.[0]?.from
      const storedSource =
        joined?.type === `queryRef` ? joined.query.from : joined
      const leading = query.orderBy?.[0]?.expression
      const ambient =
        query.from.type === `collectionRef` ? query.from.collection : undefined
      const readReference = (input: QueryIR, ref: PropRef) =>
        ambient ? IR.followRef(input, ref, ambient) : undefined
      const referenceObservation = (
        resolved: ReturnType<typeof IR.followRef>,
        leaf: QueryIR[`from`] | undefined,
      ) =>
        resolved && {
          ownsCollection: Object.is(resolved.collection, peerSource),
          ownsId:
            leaf?.type === `collectionRef` &&
            resolved.sourceId === leaf.sourceId,
          alias: resolved.alias,
          path: resolved.path,
        }
      const stacked = getQueryIR(
        new Query().from({ layer: new Query().from({ stored: peerSource }) }),
      )
      const copiedRecord = getQueryIR(
        new Query()
          .from({ stored: peerSource })
          .select(({ stored }) => ({ record: { ...stored } })),
      )
      const descriptor = collectionOptions(`unbound-order-source`, () => ({
        id: `unbound-order-source`,
        getKey: (row: { id: number; rank: number }) => row.id,
        sync: { sync: ({ markReady }) => markReady() },
      }))
      const unbound = getQueryIR(new Query().from({ row: descriptor }))
      const unionResult = getQueryIR(
        new Query().unionAll(
          new Query()
            .from({ left: peerSource })
            .select(({ left }) => ({ rank: left.rank })),
          new Query()
            .from({ right: rootSource })
            .select(({ right }) => ({ rank: right.rank })),
        ),
      )
      const storedRank = new PropRef([`rank`])
      const resolution = (input: QueryIR) => {
        try {
          return readReference(input, storedRank) ? `resolved` : `unresolved`
        } catch (error) {
          return {
            error: error instanceof Error ? error.message : String(error),
          }
        }
      }
      if (joined)
        observe(
          `reach`,
          `${receiver}/${joined.type === `queryRef` ? `query reference` : `direct`}`,
        )
      observe(`result`, {
        ids: live?.toArray.map(({ id }) => id) ?? [...effectIds],
        rootHasRankIndex: [...rootSource.indexes.values()].some((index) =>
          index.matchesField([`rank`]),
        ),
        reference: referenceObservation(
          leading?.type === `ref` ? readReference(query, leading) : undefined,
          storedSource,
        ),
        implicitReference: referenceObservation(
          leading?.type === `ref`
            ? readReference(
                { ...query, select: undefined },
                new PropRef(leading.path),
              )
            : undefined,
          storedSource,
        ),
        stackedReference: referenceObservation(
          readReference(stacked, new PropRef([`rank`])),
          stacked.from.type === `queryRef`
            ? stacked.from.query.from
            : undefined,
        ),
        missingReference:
          readReference(query, new PropRef([`missing`, `rank`], `missing`)) ===
          undefined,
        copiedRecordResolves:
          readReference(copiedRecord, new PropRef([`record`])) !== undefined,
        unboundDescriptor: resolution(unbound),
        unionResult: resolution(unionResult),
      })
    }, [
      () => live?.cleanup(),
      () => effect?.dispose(),
      () => rootSource.cleanup(),
      () => peerSource.cleanup(),
      () => warning.mockRestore(),
    ])
  },
  check({ required }, trace, expected) {
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `result`,
    )?.value
    if (JSON.stringify(actual) !== JSON.stringify(expected))
      return violation(
        `joined order index owner`,
        `The window or automatic rank index disagreed with the lexical owner of its order term.`,
        joinedOrderIndexLaw,
        { actual, expected },
      )
    return trace.some(
      ({ checkpoint, value }) => checkpoint === `reach` && value === required,
    )
      ? pass
      : violation(
          `joined order reach`,
          `The history omitted its authored joined source form.`,
          joinedOrderIndexLaw,
        )
  },
  calibrations: joinedOrderIndexConstructions.map(({ name }) => ({
    name: `${name}: rejects missing joined order reach`,
    law: joinedOrderIndexLaw,
    history: { constructed: name },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/** One lexical source may serve two compiled views. A finite prefix must
 * cover both windows, and incompatible orders require full acquisition. */
const sharedOrderShapes = [
  `wider first`,
  `wider second`,
  `opposite orders`,
  `residual first`,
  `residual second`,
  `functional filter first`,
  `unfiltered left join`,
  `filtered left join`,
] as const
const movedSharedOrderState = `moved compiled windows`
type SharedOrderHistory = {
  shape: (typeof sharedOrderShapes)[number]
  narrow: number
  gap: number
  offset: number
}
const sharedOrderLaw = `Every compiled view of a lexical source contributes to its acquisition coverage. The source can use a finite prefix only when one provider order covers every view.`
const requiredSharedOrder = new WeakMap<SharedOrderHistory, string>()
const sharedOrderConstructions = sharedOrderShapes.flatMap((shape) =>
  Array.from({ length: 5 }, (_, index) => ({
    name: `${shape}/${index}`,
    enters: [shape, movedSharedOrderState],
    build(sample: SharedOrderHistory) {
      const history = { ...sample, shape }
      requiredSharedOrder.set(history, shape)
      return history
    },
  })),
)

oracleProperty({
  id: `index-suggestion.shared-order-coverage`,
  law: {
    statement: sharedOrderLaw,
    authority: `Live-query ARCHITECTURE.md, ordered requests, continuation, and recovery; the exported compiler's per-source OrderByOptimizationInfo contract.`,
    limits: `Two compilations over one lexical source and one installed rank index. One source plan describes both windows at the empty input checkpoint, then both compiled windows move to a later offset. Histories vary requested widths, common offsets, direction, and an explicit locally evaluated filter on either query.`,
  },
  owns: [`src/query/compiler/order-by.ts#processOrderBy`],
  histories: {
    arbitrary: fc.record({
      shape: fc.constantFrom(...sharedOrderShapes),
      narrow: fc.integer({ min: 1, max: 3 }),
      gap: fc.integer({ min: 1, max: 5 }),
      offset: fc.integer({ min: 0, max: 3 }),
    }),
    runs: 12,
    fixedSeeds: [2326],
    states: [...sharedOrderShapes, movedSharedOrderState],
    constructed: sharedOrderConstructions,
  },
  resolve(history) {
    return {
      ...history,
      required: requiredSharedOrder.get(history) ?? history.shape,
    }
  },
  model({ shape, narrow, gap, offset }) {
    return {
      coverage: {
        ownership: `stored`,
        bound: { offset, limit: narrow + gap },
        missing: narrow + gap,
        requiresFull:
          shape === `opposite orders` ||
          shape.startsWith(`residual`) ||
          shape === `functional filter first`,
        joinedFilters: shape === `filtered left join` ? 1 : 0,
      },
      // Both views move by the same distance. Their enclosing source prefix
      // moves by that distance and keeps the larger window's width.
      movedBound: { offset: offset + gap, limit: narrow + gap },
    }
  },
  async driver({ shape, narrow, gap, offset }, observe) {
    const source = createCollection(
      mockSyncCollectionOptions<{ id: number; rank: number }>({
        id: `shared-order-source`,
        getKey: ({ id }) => id,
        initialData: [],
        autoIndex: `off`,
      }),
    )
    const warning = vi.spyOn(console, `warn`).mockImplementation(() => {})
    await withOracleCleanup(() => {
      source.createIndex(({ rank }) => rank, { indexType: BasicIndex })
      const from = new Query().from({ stored: source })
      const firstIsWider = shape !== `wider second`
      const firstWidth = firstIsWider ? narrow + gap : narrow
      const first = shape.endsWith(`left join`)
        ? getQueryIR(
            (shape === `filtered left join`
              ? from
                  .leftJoin({ peer: source }, ({ stored, peer }) =>
                    eq(stored.id, peer.id),
                  )
                  .where(({ peer }) => eq(peer.rank, 0))
              : from.leftJoin({ peer: source }, ({ stored, peer }) =>
                  eq(stored.id, peer.id),
                )
            )
              .orderBy(({ stored }) => stored.rank)
              .offset(offset)
              .limit(firstWidth),
          )
        : shape === `functional filter first`
          ? getQueryIR(
              from.fn
                .where(({ stored }) => stored.id === 1)
                .orderBy(({ stored }) => stored.rank)
                .offset(offset)
                .limit(firstWidth),
            )
          : getQueryIR(
              from
                .orderBy(({ stored }) => stored.rank)
                .offset(offset)
                .limit(firstWidth),
            )
      const second = getQueryIR(
        from
          .orderBy(
            ({ stored }) => stored.rank,
            shape === `opposite orders` ? `desc` : `asc`,
          )
          .offset(offset)
          .limit(firstIsWider ? narrow : narrow + gap),
      )
      const residual = (query: QueryIR): QueryIR => ({
        ...query,
        where: [
          {
            expression: eq(new PropRef([`stored`, `id`], `stored`), 1),
            residual: true,
          },
        ],
      })
      const plans = [
        shape === `residual first` ? residual(first) : first,
        shape === `residual second` ? residual(second) : second,
      ]
      const graph = new D2()
      const input = graph.newInput<[number, { id: number; rank: number }]>()
      const peerInput = graph.newInput<[number, { id: number; rank: number }]>()
      const output: Record<string, OrderByOptimizationInfo> = {}
      const moves: Array<(window: WindowOptions) => void> = []
      try {
        for (const plan of plans)
          compileQuery(
            plan,
            { stored: input, peer: peerInput },
            { [source.id]: source },
            {},
            {},
            new Set(),
            output,
            (move) => moves.push(move),
          )
      } catch (error) {
        observe(`coverage`, {
          failure: error instanceof Error ? error.message : String(error),
        })
        return
      }
      const info =
        first.from.type === `collectionRef`
          ? output[first.from.sourceId]
          : undefined
      observe(
        `coverage`,
        info && {
          ownership: info.alias,
          bound: { offset: info.offset, limit: info.limit },
          missing: info.dataNeeded?.(),
          requiresFull: info.requiresFullSource,
          joinedFilters: info.joinedFilterSourceIds?.length ?? 0,
        },
      )
      if (first.from === second.from && info) observe(`reach`, shape)
      if (info && moves.length === 2) {
        try {
          graph.finalize()
          for (const move of moves) move({ offset: offset + gap })
          observe(`reach`, movedSharedOrderState)
          observe(`moved bound`, { offset: info.offset, limit: info.limit })
        } catch (error) {
          observe(`moved bound`, {
            failure: error instanceof Error ? error.message : String(error),
          })
        }
      }
    }, [() => source.cleanup(), () => warning.mockRestore()])
  },
  check({ required }, trace, expected) {
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `coverage`,
    )?.value
    if (JSON.stringify(actual) !== JSON.stringify(expected.coverage))
      return violation(
        `shared order coverage`,
        `The source plan omitted a compiled view.`,
        sharedOrderLaw,
        { actual, expected: expected.coverage },
      )
    const moved = trace.find(
      ({ checkpoint }) => checkpoint === `moved bound`,
    )?.value
    if (JSON.stringify(moved) !== JSON.stringify(expected.movedBound))
      return violation(
        `shared order move`,
        `The source plan did not move with its compiled windows.`,
        sharedOrderLaw,
        { actual: moved, expected: expected.movedBound },
      )
    return trace.some(
      ({ checkpoint, value }) => checkpoint === `reach` && value === required,
    )
      ? pass
      : violation(
          `shared source reach`,
          `The views did not share one lexical source.`,
          sharedOrderLaw,
        )
  },
  calibrations: sharedOrderConstructions.map(({ name }) => ({
    name: `${name}: rejects missing shared source`,
    law: sharedOrderLaw,
    history: { constructed: name },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/** Advice attributes a bounded order fallback to its actual cause. The
 * example's selector and comparison options must name an applicable index.
 * Development owns those messages. Production and an unbundled host without
 * process still construct the same valid query. */
const orderedAdviceStates = [
  `locale comparison mismatch`,
  `lexical comparison mismatch`,
  `custom with matching index`,
  `virtual leading field`,
  `production construction`,
  `processless construction`,
] as const
type OrderedAdviceHistory = {
  state: (typeof orderedAdviceStates)[number]
  length: number
}
const orderedAdviceLaw = `Bounded ordering reports the applicable development diagnostic with copyable options and remains silent in production or without process.`
const requiredOrderedAdvice = new WeakMap<
  OrderedAdviceHistory,
  OrderedAdviceHistory[`state`]
>()
const orderedAdviceConstructions = orderedAdviceStates.flatMap((state) =>
  Array.from({ length: 5 }, (_, index) => ({
    name: `${state}/${index}`,
    enters: [state],
    build(sample: OrderedAdviceHistory) {
      const history = { ...sample, state }
      requiredOrderedAdvice.set(history, state)
      return history
    },
  })),
)

oracleProperty({
  id: `index-suggestion.ordered-advice-boundaries`,
  law: {
    statement: orderedAdviceLaw,
    authority: `The development-only bounded-order diagnostic in order-by.ts and ARCHITECTURE's Ordered requests, continuation, and recovery, including custom local collation and virtual fields.`,
    limits: `One installed source, one bounded live query, and console warnings at synchronous compilation. Node production mode and a synchronous processless compilation exercise host suppression. This property compares diagnostic contents without compiling a bundle.`,
  },
  owns: [`src/query/compiler/order-by.ts#warnOrderIndexFallback`],
  histories: {
    arbitrary: fc.record({
      state: fc.constantFrom(...orderedAdviceStates),
      length: fc.integer({ min: 1, max: 8 }),
    }),
    runs: 12,
    fixedSeeds: [2326],
    states: orderedAdviceStates,
    constructed: orderedAdviceConstructions,
  },
  resolve(history) {
    return {
      ...history,
      requiredState: requiredOrderedAdvice.get(history) ?? history.state,
    }
  },
  model({ state, length }) {
    const collation =
      state === `locale comparison mismatch`
        ? `locale`
        : state === `lexical comparison mismatch`
          ? `lexical`
          : undefined
    const custom = state === `custom with matching index`
    const virtual = state === `virtual leading field`
    const warnings =
      collation !== undefined
        ? [
            {
              kind: `mismatch`,
              describedComparison: { nulls: `last`, stringSort: collation },
              comparison: { nulls: `last`, stringSort: collation },
              orderedIndexType: true,
              validDirection: true,
              localeHint: collation === `locale`,
              selection: JSON.stringify([
                `A${`a`.repeat(length + 1)}`,
                `B${`b`.repeat(length)}`,
              ]),
            },
          ]
        : custom
          ? [{ kind: `custom` }]
          : virtual
            ? [{ kind: `virtual` }]
            : []
    return { rows: [custom ? 2 : 1], warnings }
  },
  async driver({ state, length }, observe) {
    const rows = [
      { id: 1, name: `A${`a`.repeat(length + 1)}` },
      { id: 2, name: `B${`b`.repeat(length)}` },
    ]
    const source = createCollection(
      mockSyncCollectionOptions({
        id: `bounded-order-advice`,
        getKey: ({ id }) => id,
        initialData: rows,
        autoIndex: `off`,
      }),
    )
    const warning = vi.spyOn(console, `warn`).mockImplementation(() => {})
    const compare = (left: string, right: string) => left.length - right.length
    const custom = state === `custom with matching index`
    const virtual = state === `virtual leading field`
    const stringSort =
      state === `lexical comparison mismatch` ? `lexical` : `locale`
    const hasMismatchedIndex = state.endsWith(`comparison mismatch`)
    const construct = () =>
      createLiveQueryCollection((q) => {
        const from = q.from({ row: source })
        return (
          virtual
            ? from
                .orderBy(({ row }) => row.$hasPendingWrites)
                .orderBy(({ row }) => row.id)
            : from.orderBy(
                ({ row }) => row.name,
                custom
                  ? { stringSort: `custom`, compare }
                  : { stringSort, nulls: `last` },
              )
        ).limit(1)
      })
    let live: ReturnType<typeof construct> | undefined
    await withOracleCleanup(async () => {
      await source.stateWhenReady()
      if (hasMismatchedIndex || custom)
        source.createIndex((row) => row.name, {
          indexType: BasicIndex,
          options: {
            compareOptions: custom
              ? {
                  direction: `asc`,
                  nulls: `first`,
                  stringSort: `custom`,
                  compare,
                }
              : { direction: `asc`, nulls: `first`, stringSort: `locale` },
          },
        })
      const nodeProcess = process
      const previousEnvironment = nodeProcess.env.NODE_ENV
      const processDescriptor = Object.getOwnPropertyDescriptor(
        globalThis,
        `process`,
      )
      const processless = state === `processless construction`
      const production = state === `production construction`
      if (production) Reflect.set(nodeProcess.env, `NODE_ENV`, `production`)
      if (processless) Reflect.deleteProperty(globalThis, `process`)
      let entered = false
      let constructionError: string | undefined
      try {
        entered = processless
          ? !Reflect.has(globalThis, `process`)
          : production
            ? nodeProcess.env.NODE_ENV === `production`
            : source.size === rows.length
        live = construct()
      } catch (error) {
        constructionError =
          error instanceof Error ? error.message : String(error)
      } finally {
        if (processless && processDescriptor)
          Object.defineProperty(globalThis, `process`, processDescriptor)
        if (production) {
          if (previousEnvironment === undefined) delete nodeProcess.env.NODE_ENV
          else nodeProcess.env.NODE_ENV = previousEnvironment
        }
      }
      if (entered) observe(`reach`, state)
      if (!live) {
        observe(`result`, { error: constructionError })
        return
      }
      await live.preload()
      const warnings = warning.mock.calls
        .map(([message]) => String(message))
        .filter((message) => message.includes(`orderBy with limit`))
        .map((message) => {
          if (
            message.includes(`same compare function reference`) &&
            message.includes(`full source request`)
          )
            return { kind: `custom` }
          if (
            message.includes(`orders virtual field "\u0024hasPendingWrites"`) &&
            !message.includes(`createIndex`)
          )
            return { kind: `virtual` }
          if (!message.includes(`none uses the query's compareOptions`))
            return { kind: `unknown`, message }
          const description = message.split(`After importing`, 1)[0]
          const described =
            /nulls:\s*"([^"]+)"[^\n]*stringSort:\s*"([^"]+)"/.exec(
              description ?? ``,
            )
          const selection = selectWithSuggestedIndex(message, rows)
          const options = selection.compareOptions
          return {
            kind: `mismatch`,
            describedComparison: {
              nulls: described?.[1],
              stringSort: described?.[2],
            },
            comparison: {
              nulls: options?.nulls,
              stringSort: options?.stringSort ?? `locale`,
            },
            orderedIndexType: selection.orderedIndexType,
            validDirection:
              options?.direction === `asc` || options?.direction === `desc`,
            localeHint: message.includes(
              `including the same locale and localeOptions`,
            ),
            selection: selection.selection,
          }
        })
      observe(`result`, { rows: live.toArray.map(({ id }) => id), warnings })
    }, [
      () => live?.cleanup(),
      () => source.cleanup(),
      () => warning.mockRestore(),
    ])
  },
  check({ requiredState }, trace, expected) {
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `result`,
    )?.value
    if (JSON.stringify(actual) !== JSON.stringify(expected))
      return violation(
        `bounded order advice`,
        `Construction, published order, or warning disagreed with the authored diagnostic boundary.`,
        orderedAdviceLaw,
        { actual, expected },
      )
    if (
      !trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `reach` && value === requiredState,
      )
    )
      return violation(
        `advice construction`,
        `The designated host or index scenario did not reach compilation.`,
        orderedAdviceLaw,
      )
    return pass
  },
  calibrations: orderedAdviceConstructions.map(({ name }) => ({
    name: `${name}: rejects missing advice reach`,
    law: orderedAdviceLaw,
    history: { constructed: name },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/**
 * A bounded ordered query should explain why its ordered source prefix cannot
 * use an index. The diagnostic distinguishes an absent field index, a
 * compare-options mismatch, an order-ineligible index, a virtual field, and
 * a custom local comparator whose provider order cannot be paginated. Any
 * usable candidate suppresses the index warning, not the custom-sort warning.
 *
 * This finite grammar crosses field identity, null placement, ordered-read
 * capability, and multiple candidates. Separate custom and unindexed on-demand
 * cells observe provider request shape after preload, so the message's work
 * claim is checked against a public source acquisition. Lower-level index tests
 * own other comparison-option dimensions; production-build suppression remains
 * outside this owner.
 */
type OrderedIndexCandidate = {
  field: `id` | `name`
  nulls: `first` | `last`
  ordered: boolean
  direction?: `asc` | `desc`
}

type OrderedIndexDiagnostic =
  `none` | `missing-field` | `compare-options` | `ordered-capability`

// The warning follows the cause that remains after considering every candidate.
function expectedOrderedIndexDiagnostic(
  candidates: ReadonlyArray<OrderedIndexCandidate>,
): OrderedIndexDiagnostic {
  const fieldCandidates = candidates.filter(({ field }) => field === `name`)
  if (fieldCandidates.length === 0) return `missing-field`
  const comparable = fieldCandidates.filter(({ nulls }) => nulls === `last`)
  if (comparable.length === 0) return `compare-options`
  if (comparable.some(({ ordered }) => ordered)) return `none`
  return `ordered-capability`
}

// The check: the warnings match the diagnostic the model predicts, and name
// the cause that remains after every candidate is considered.
function expectOrderedIndexMessages(
  messages: ReadonlyArray<string>,
  expected: OrderedIndexDiagnostic,
): void {
  expect(messages).toHaveLength(expected === `none` ? 0 : 1)
  if (expected === `missing-field`) {
    expect(messages[0]).toContain(`requires an index on "name"`)
  }
  if (expected === `compare-options`) {
    expect(messages[0]).toContain(
      `found an index on "name", but none uses the query's compareOptions`,
    )
    // Direction completes the copyable options object, but an index in
    // the other direction can be read in reverse.
    expect(messages[0]).toContain(`direction: "asc"`)
    expect(messages[0]).toContain(`nulls: "last"`)
    expect(messages[0]).toContain(`stringSort: "locale"`)
    expect(messages[0]).toContain(`importing BasicIndex`)
    expect(messages[0]).toContain(`The index direction may differ.`)
    expect(messages[0]).toContain(`options: { compareOptions:`)
  }
  if (expected === `ordered-capability`) {
    expect(messages[0]).toContain(
      `found an index on "name" with matching compareOptions, but none supports ordered lazy loading`,
    )
  }
}

describe(`bounded orderBy index diagnostics`, () => {
  const scenarios: ReadonlyArray<{
    name: string
    candidates: ReadonlyArray<OrderedIndexCandidate>
  }> = [
    { name: `no indexes`, candidates: [] },
    {
      name: `only another field`,
      candidates: [{ field: `id`, nulls: `last`, ordered: true }],
    },
    {
      name: `same field with other compare options`,
      candidates: [{ field: `name`, nulls: `first`, ordered: true }],
    },
    {
      name: `same field and options with unusable ordering`,
      candidates: [{ field: `name`, nulls: `last`, ordered: false }],
    },
    {
      name: `usable index`,
      candidates: [{ field: `name`, nulls: `last`, ordered: true }],
    },
    {
      name: `usable index in reverse direction`,
      candidates: [
        { field: `name`, nulls: `last`, ordered: true, direction: `desc` },
      ],
    },
    {
      name: `mismatch before usable index`,
      candidates: [
        { field: `name`, nulls: `first`, ordered: true },
        { field: `name`, nulls: `last`, ordered: true },
      ],
    },
    {
      name: `unusable before usable index`,
      candidates: [
        { field: `name`, nulls: `last`, ordered: false },
        { field: `name`, nulls: `last`, ordered: true },
      ],
    },
    {
      name: `usable before unusable index`,
      candidates: [
        { field: `name`, nulls: `last`, ordered: true },
        { field: `name`, nulls: `last`, ordered: false },
      ],
    },
    {
      name: `usable before mismatched index`,
      candidates: [
        { field: `name`, nulls: `last`, ordered: true },
        { field: `name`, nulls: `first`, ordered: true },
      ],
    },
    {
      name: `mismatch and unusable matching index`,
      candidates: [
        { field: `name`, nulls: `first`, ordered: true },
        { field: `name`, nulls: `last`, ordered: false },
      ],
    },
    {
      name: `unusable matching index before mismatch`,
      candidates: [
        { field: `name`, nulls: `last`, ordered: false },
        { field: `name`, nulls: `first`, ordered: true },
      ],
    },
  ]
  const runOrderedScenario = async (scenario: (typeof scenarios)[number]) => {
    const warning = vi.spyOn(console, `warn`).mockImplementation(() => {})
    const source = createCollection(
      mockSyncCollectionOptions<{ id: number; name: string }>({
        id: `ordered-index-diagnostic-${scenario.name}`,
        getKey: (row) => row.id,
        initialData: [
          { id: 1, name: `Charlie` },
          { id: 2, name: `Alice` },
          { id: 3, name: `Bob` },
        ],
        autoIndex: `off`,
      }),
    )
    let query: ReturnType<typeof createLiveQueryCollection> | undefined
    await withOracleCleanup(async () => {
      await source.stateWhenReady()
      for (const candidate of scenario.candidates) {
        source.createIndex((row) => row[candidate.field], {
          indexType: BasicIndex,
          options: {
            compareOptions: {
              direction: candidate.direction ?? `asc`,
              nulls: candidate.nulls,
              stringSort: `locale`,
            },
            ...(candidate.ordered
              ? {}
              : { compareFn: (a: string, b: string) => b.localeCompare(a) }),
          },
        })
      }

      query = createLiveQueryCollection((q) =>
        q
          .from({ row: source })
          .orderBy(({ row }) => row.name, {
            direction: `asc`,
            nulls: `last`,
          })
          .limit(2),
      )

      await query.preload()
      const publishedNames = query.toArray.map((row) => row.name)
      oracleAssertion(`bounded ordered publication`, () =>
        expect(publishedNames).toEqual([`Alice`, `Bob`]),
      )
      const messages = warning.mock.calls
        .flat()
        .filter(
          (message): message is string =>
            typeof message === `string` &&
            message.includes(`orderBy with limit`),
        )
      const expected = expectedOrderedIndexDiagnostic(scenario.candidates)
      oracleAssertion(`ordered index diagnostic`, () =>
        expectOrderedIndexMessages(messages, expected),
      )
    }, [
      () => warning.mockRestore(),
      () => query?.cleanup(),
      () => source.cleanup(),
    ])
  }
  oracleProperty({
    id: `index-suggestion.ordered-diagnostic`,
    law: {
      statement: `A bounded ordered query warns with the cause that remains after considering every index candidate: no field index, mismatched compareOptions, or no ordered-read capability; any usable candidate suppresses the warning.`,
      authority: indexSuggestionAuthority,
      limits: `The fixed finite candidate grammar over field identity, null placement and ordered-read capability, with up to two candidates.`,
    },
    owns: [
      `src/indexes/index-registry.ts#checkCollectionSizeForIndex`,
      `src/query/compiler/order-by.ts#warnOrderIndexFallback`,
    ],
    histories: scenarios,
    label: ({ name }) => name,
    resolve: (scenario) => ({ scenario }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `index-suggestion.ordered-diagnostic`,
        plan,
        observe,
        () => runOrderedScenario(plan.scenario),
      ),
    check: forwardAssertionJudgment,
  })

  // A local index cannot confer a provider collation identity. Even a
  // comparator-compatible index must leave the full-source cost visible.
})

/** A cold adapter owns stored fields alone. It serves actual requested rows,
 * so a wrong hint cannot be rescued by a source row that was already installed.
 * The model sorts the complete provider relation independently. Collection
 * order and Effect membership are separate public observations. */
const providerOrderShapes = [
  `whole row bounded`,
  `virtual leading bounded`,
  `virtual trailing bounded`,
  `virtual leading unbounded`,
  `virtual trailing unbounded`,
  `virtual only unbounded`,
  `custom only unbounded`,
  `computed only unbounded`,
  `stored bounded`,
  `stored unbounded`,
  `stored filtered bounded`,
  `stored filtered unbounded`,
  `stored zero window`,
  `stored nested unbounded`,
  `plain unbounded`,
  `selected stored bounded`,
  `projected stored unbounded`,
  `projected inherited unbounded`,
  `projected functional renamed unbounded`,
  `projected functional same-name unbounded`,
  `projected functional renamed bounded`,
  `projected functional same-name bounded`,
  `projected nested renamed unbounded`,
  `projected nested same-name unbounded`,
  `projected nested stored unbounded`,
  `projected nested whole row unbounded`,
  `projected nested record unbounded`,
  `projected spread unbounded`,
  `projected spread explicit override unbounded`,
  `projected spread implicit override unbounded`,
  `projected spread optional override unbounded`,
] as const
const providerOrderReceivers = [`collection`, `effect`] as const
type ProviderOrderHistory = {
  shape: (typeof providerOrderShapes)[number]
  receiver: (typeof providerOrderReceivers)[number]
  seedRank: number
  gap: number
  direction: `asc` | `desc`
  skipFirst: boolean
}
type ProviderOrderRow = { id: number; rank?: number; nested?: { rank: number } }
type ProviderOrderObservation = {
  order: Array<{
    path: Array<string> | null
    direction: string
    nulls: string
    stringSort: string | undefined
  }>
  limit: number | null
  offset: number
  where: boolean
  whereIds: Array<number>
  cursor: boolean
}

function createColdOrderSource<TRow extends { id: number }>(
  id: string,
  rows: ReadonlyArray<TRow>,
  fields: ReadonlyArray<Extract<keyof TRow, string>>,
  requests: Array<ProviderOrderObservation>,
  defaultStringCollation: StringCollationConfig = { stringSort: `lexical` },
) {
  const source = createCollection<TRow, number>({
    id,
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    autoIndex: `off`,
    defaultStringCollation,
    sync: {
      sync({ begin, write, commit, markReady }) {
        markReady()
        return {
          loadSubset({ orderBy, limit, offset, where, cursor }) {
            const order = (orderBy ?? []).map(
              ({ expression, compareOptions }) => ({
                path: expression.type === `ref` ? expression.path : null,
                direction: compareOptions.direction,
                nulls: compareOptions.nulls,
                stringSort: compareOptions.stringSort,
              }),
            )
            requests.push({
              order,
              limit: limit ?? null,
              offset: offset ?? 0,
              where: where !== undefined,
              whereIds: rows
                .filter(
                  (row) =>
                    !where || evaluateReferenceExpression(where, row) === true,
                )
                .map((row) => row.id)
                .sort((a, b) => a - b),
              cursor: cursor !== undefined,
            })
            const terms = order.map(({ path, direction, stringSort }) => {
              const field = fields.find(
                (candidate) => path?.length === 1 && candidate === path[0],
              )
              if (field === undefined)
                throw new Error(
                  `Provider order refers to an unavailable stored field`,
                )
              return { field, direction, stringSort }
            })
            const page = rows.filter(
              (row) =>
                (!where || evaluateReferenceExpression(where, row) === true) &&
                (!cursor ||
                  evaluateReferenceExpression(cursor.whereFrom, row) === true ||
                  evaluateReferenceExpression(cursor.whereCurrent, row) ===
                    true),
            )
            page.sort((left, right) => {
              for (const { field, direction, stringSort } of terms) {
                const a = left[field]
                const b = right[field]
                const difference =
                  typeof a === `string` && typeof b === `string`
                    ? stringSort === `locale`
                      ? a.localeCompare(b, `en-US`)
                      : Number(a > b) - Number(a < b)
                    : Number(a) - Number(b)
                if (difference !== 0)
                  return direction === `desc` ? -difference : difference
              }
              return 0
            })
            const start = cursor ? 0 : (offset ?? 0)
            let end = limit === undefined ? page.length : start + limit
            const leading = terms[0]?.field
            const boundary = page[end - 1]
            // The adapter answers through the complete leading-value tie.
            if (leading !== undefined && boundary) {
              while (
                end < page.length &&
                page[end]?.[leading] === boundary[leading]
              )
                end++
            }
            begin()
            for (const value of page.slice(start, end)) {
              if (!source.has(value.id)) write({ type: `insert`, value })
            }
            return commit()
          },
        }
      },
    },
  })
  return source
}

const providerOrderStates = providerOrderShapes.flatMap((shape) =>
  providerOrderReceivers.map((receiver) => ({
    shape,
    receiver,
    state: `${shape}/${receiver}`,
  })),
)
const requiredProviderOrder = new WeakMap<ProviderOrderHistory, string>()
const providerOrderLaw = `An emitted provider order uses the authored stored fields and resolved collation. A directly loadable source predicate and direct unbounded stored order remain part of the provider's exact demand. Bounded orders may establish the result through full acquisition. A zero-width window has no result rows. Orders that depend on local virtual fields, whole-row identity, or opaque projections acquire the complete source and order it locally.`
const providerOrderConstructions = providerOrderStates.flatMap(
  ({ shape, receiver, state }) =>
    Array.from({ length: 5 }, (_, index) => ({
      name: `${state}/${index}`,
      enters: [state],
      build(sample: ProviderOrderHistory) {
        const history = { ...sample, shape, receiver }
        requiredProviderOrder.set(history, state)
        return history
      },
    })),
)

oracleProperty({
  id: `index-suggestion.provider-order-refinement`,
  law: {
    statement: providerOrderLaw,
    authority: `LoadSubsetOptions.where/orderBy and ordered-prefix semantics, the live-query guide's virtual-field and computed-order contracts, ARCHITECTURE.md's ordered requests, exact request data and lexical source identity rules, and the exact unlimited order witness in electric-live-query.test.ts.`,
    limits: `One cold on-demand source through Collection and Effect. One row in the whole-row case, otherwise three rows and up to two authored terms. Ascending or descending, a bounded window of one with offset zero or one, an unbounded order, or a zero-width stored-order window. Direct stored orders also cross a numeric source predicate that excludes one provider row. Zero-width histories judge empty public output and admit either no acquisition or a valid acquisition; they impose no provider-work or readiness deadline. A virtual key can lead the order or break a rank tie. A computed term negates a stored rank. The ordinary subscription adapter accepts single-column fields; an unbounded nested stored order stays local. Functional and nested structured subqueries expose a negated rank with output names that may match a source name. Checks the first request's fields, predicate denotation and bounds and rejects an unrepresentable order on any request.`,
  },
  owns: [
    `src/query/live/utils.ts#computeSubscriptionOrderByHints`,
    `src/query/live/collection-subscriber.ts#CollectionSubscriber.subscribeToMatchingChanges`,
    `src/query/effect.ts#EffectPipelineRunner.buildSubscriptionOptions`,
    `src/query/compiler/order-by.ts#processOrderBy`,
    `src/query/ir.ts#followRef`,
  ],
  histories: {
    arbitrary: fc.record({
      shape: fc.constantFrom(...providerOrderShapes),
      receiver: fc.constantFrom(...providerOrderReceivers),
      seedRank: fc.integer({ min: -30, max: 30 }),
      gap: fc.integer({ min: 1, max: 20 }),
      direction: fc.constantFrom(`asc` as const, `desc` as const),
      skipFirst: fc.boolean(),
    }),
    runs: 12,
    fixedSeeds: [2326],
    states: providerOrderStates.map(({ state }) => state),
    constructed: providerOrderConstructions,
  },
  resolve(history) {
    const wholeRow = history.shape === `whole row bounded`
    const oneRow =
      wholeRow || history.shape === `projected nested record unbounded`
    const spreadMayOmitRank =
      history.shape === `projected spread optional override unbounded`
    const flatRows: Array<ProviderOrderRow> = oneRow
      ? [{ id: 1, rank: history.seedRank }]
      : [
          { id: 3, rank: history.seedRank + history.gap },
          { id: 1, rank: history.seedRank },
          {
            id: 2,
            ...(!spreadMayOmitRank && {
              rank: history.shape.startsWith(`virtual trailing`)
                ? history.seedRank
                : history.seedRank + 2 * history.gap,
            }),
          },
        ]
    const rows =
      history.shape === `stored nested unbounded`
        ? flatRows.map(({ id, rank }) => ({ id, nested: { rank: rank! } }))
        : flatRows
    const zeroWindow = history.shape === `stored zero window`
    const filtered = history.shape.startsWith(`stored filtered`)
    const bounded = zeroWindow || history.shape.endsWith(` bounded`)
    return {
      ...history,
      rows,
      bounded,
      filtered,
      zeroWindow,
      offset: bounded && !zeroWindow && !wholeRow && history.skipFirst ? 1 : 0,
      required:
        requiredProviderOrder.get(history) ??
        `${history.shape}/${history.receiver}`,
    }
  },
  model({
    shape,
    receiver,
    rows,
    bounded,
    filtered,
    zeroWindow,
    direction,
    offset,
    seedRank,
    gap,
  }) {
    // Source rows expose their numeric keys locally. A functional projection
    // reverses the stored rank. The complete relation predicts the prefix.
    const transformed =
      shape === `computed only unbounded` ||
      shape.startsWith(`projected functional`) ||
      shape === `projected nested renamed unbounded` ||
      shape === `projected nested same-name unbounded` ||
      shape === `projected spread explicit override unbounded`
    const rank = (row: ProviderOrderRow) =>
      row.nested?.rank ?? row.rank ?? seedRank - gap
    // The authored numeric predicate excludes key 1 before ranking. Its
    // denotation is independent of the predicate the adapter actually receives.
    const eligible = rows.filter(({ id }) => !filtered || id > 1)
    const ranked = [...eligible].sort((left, right) => {
      const leading =
        shape.startsWith(`virtual leading`) ||
        shape === `virtual only unbounded`
          ? left.id - right.id
          : rank(left) - rank(right)
      if (leading === 0 && shape.startsWith(`virtual trailing`))
        return direction === `asc` ? right.id - left.id : left.id - right.id
      const difference = transformed ? -leading : leading
      return direction === `asc` ? difference : -difference
    })
    const ids = ranked
      .slice(offset, bounded ? offset + (zeroWindow ? 0 : 1) : undefined)
      .map(({ id }) => id)
    if (receiver === `effect` || shape === `plain unbounded`)
      ids.sort((a, b) => a - b)
    return {
      ids,
      storedOrder: [
        { path: [`rank`], direction, nulls: `last`, stringSort: `lexical` },
        {
          path: [`id`],
          direction: `asc`,
          nulls: `last`,
          stringSort: `lexical`,
        },
      ],
      // The exact-demand law applies to a direct stored order on the source.
      // The provider can load its entire matching relation in that order.
      requiresStoredOrder:
        shape === `stored unbounded` || shape === `stored filtered unbounded`,
      localOrder:
        transformed ||
        shape.startsWith(`virtual`) ||
        shape === `custom only unbounded` ||
        shape === `stored nested unbounded` ||
        shape === `plain unbounded` ||
        shape === `whole row bounded` ||
        shape === `projected nested record unbounded` ||
        shape === `projected spread optional override unbounded`,
      bounded,
      filtered,
      zeroWindow,
      filterIds: eligible.map(({ id }) => id).sort((a, b) => a - b),
    }
  },
  async driver(
    {
      shape,
      receiver,
      rows,
      bounded,
      filtered,
      zeroWindow,
      direction,
      offset,
      seedRank,
      gap,
    },
    observe,
  ) {
    const requests: Array<ProviderOrderObservation> = []
    const source = createColdOrderSource(
      `cold-provider-order-source`,
      rows,
      [`rank`, `id`],
      requests,
    )
    const orderOptions = {
      direction,
      nulls: `last`,
      ...(shape !== `projected inherited unbounded` && {
        stringSort: `lexical` as const,
      }),
    } as const
    const tieOptions = { ...orderOptions, direction: `asc` } as const
    const author = (q: InitialQueryBuilder) => {
      if (shape.startsWith(`projected spread`)) {
        const projected = q.from({ entry: source }).select(({ entry }) => {
          if (shape === `projected spread explicit override unbounded`)
            return { ...entry, rank: subtract(0, entry.rank) }
          if (shape === `projected spread implicit override unbounded`) {
            const explicit = { rank: subtract(0, entry.rank) }
            return { ...explicit, ...entry }
          }
          if (shape === `projected spread optional override unbounded`) {
            const explicit = { rank: seedRank - gap }
            return { ...explicit, ...entry }
          }
          return { ...entry, marker: entry.id }
        })
        return q
          .from({ shown: projected })
          .orderBy(({ shown }) => shown.rank, orderOptions)
          .orderBy(({ shown }) => shown.id, tieOptions)
          .select(({ shown }) => ({ id: shown.id }))
      }
      if (shape.startsWith(`projected nested`)) {
        const from = q.from({ entry: source })
        if (shape === `projected nested record unbounded`) {
          const projected = from.select(({ entry }) => ({
            id: entry.id,
            nested: { undefined: entry.rank },
          }))
          return q
            .from({ shown: projected })
            .orderBy(({ shown }) => shown.nested, orderOptions)
            .orderBy(({ shown }) => shown.id, tieOptions)
            .select(({ shown }) => ({ id: shown.id }))
        }
        if (shape === `projected nested whole row unbounded`) {
          const projected = from.select(({ entry }) => ({
            id: entry.id,
            nested: entry,
          }))
          return q
            .from({ shown: projected })
            .orderBy(({ shown }) => shown.nested.rank, orderOptions)
            .orderBy(({ shown }) => shown.id, tieOptions)
            .select(({ shown }) => ({ id: shown.id }))
        }
        const projected = from.select(({ entry }) => {
          const rank =
            shape === `projected nested stored unbounded`
              ? entry.rank
              : subtract(0, entry.rank)
          return { id: entry.id, entry: { rank }, nested: { rank } }
        })
        return q
          .from({ shown: projected })
          .orderBy(
            ({ shown }) =>
              shape.includes(`same-name`)
                ? shown.entry.rank
                : shown.nested.rank,
            orderOptions,
          )
          .orderBy(({ shown }) => shown.id, tieOptions)
          .select(({ shown }) => ({ id: shown.id }))
      }
      if (shape.startsWith(`projected functional`)) {
        const field = shape.includes(`same-name`) ? `rank` : `visibleRank`
        const projected = q
          .from({ stored: source })
          .fn.select(({ stored }) => ({
            id: stored.id,
            [field]: -stored.rank!,
          }))
        const order = q
          .from({ shown: projected })
          .orderBy(({ shown }) => shown[field], orderOptions)
          .orderBy(({ shown }) => shown.id, tieOptions)
          .select(({ shown }) => ({ id: shown.id }))
        return bounded ? order.offset(offset).limit(1) : order
      }
      if (shape.startsWith(`projected`)) {
        const projected = q
          .from({ stored: source })
          .select(({ stored }) => ({ id: stored.id, visibleRank: stored.rank }))
        return q
          .from({ shown: projected })
          .orderBy(({ shown }) => shown.visibleRank, orderOptions)
          .orderBy(({ shown }) => shown.id, tieOptions)
          .select(({ shown }) => ({ id: shown.id }))
      }
      const sourceRows = q.from({ row: source })
      const from = filtered
        ? sourceRows.where(({ row }) => gt(row.id, 1))
        : sourceRows
      if (shape === `plain unbounded`)
        return from.select(({ row }) => ({ id: row.id }))
      if (shape === `virtual only unbounded`)
        return from
          .orderBy(({ row }) => row.$key, orderOptions)
          .select(({ row }) => ({ id: row.id }))
      if (shape === `custom only unbounded`)
        return from
          .orderBy(({ row }) => row.rank, {
            direction,
            nulls: `last`,
            stringSort: `custom`,
            compare: (left, right) => right.localeCompare(left),
          })
          .select(({ row }) => ({ id: row.id }))
      if (shape === `computed only unbounded`)
        return from
          .orderBy(({ row }) => subtract(0, row.rank), orderOptions)
          .select(({ row }) => ({ id: row.id }))
      if (shape === `stored nested unbounded`)
        return from
          .orderBy(({ row }) => row.nested!.rank, orderOptions)
          .select(({ row }) => ({ id: row.id }))
      if (shape === `whole row bounded`)
        return from
          .orderBy(({ row }) => row, orderOptions)
          .limit(1)
          .select(({ row }) => ({ id: row.id }))
      if (shape === `selected stored bounded`)
        return from
          .select(({ row }) => ({ id: row.id, visibleRank: row.rank }))
          .orderBy(({ $selected }) => $selected.visibleRank, orderOptions)
          .orderBy(({ $selected }) => $selected.id, tieOptions)
          .offset(offset)
          .limit(1)
      const ordered = shape.startsWith(`virtual leading`)
        ? from
            .orderBy(({ row }) => row.$key, orderOptions)
            .orderBy(({ row }) => row.rank, tieOptions)
        : from
            .orderBy(({ row }) => row.rank, orderOptions)
            .orderBy(
              ({ row }) =>
                shape.startsWith(`virtual trailing`) ? row.$key : row.id,
              shape.startsWith(`virtual trailing`) && direction === `asc`
                ? { ...tieOptions, direction: `desc` }
                : tieOptions,
            )
      const selected = ordered.select(({ row }) => ({ id: row.id }))
      return bounded
        ? selected.offset(offset).limit(zeroWindow ? 0 : 1)
        : selected
    }
    const construct = () => createLiveQueryCollection(author)
    let live: ReturnType<typeof construct> | undefined
    let effect: ReturnType<typeof createEffect> | undefined
    const ids = new Map<string | number, number>()
    let failure: string | undefined
    const warning = vi.spyOn(console, `warn`).mockImplementation(() => {})
    await withOracleCleanup(async () => {
      await source.stateWhenReady()
      const startedCold = source.size === 0
      try {
        if (receiver === `collection`) {
          live = construct()
          await live.preload()
        } else {
          effect = createEffect<{ id: number }>({
            query: author,
            onBatch(events) {
              for (const event of events) {
                if (event.type === `exit`) ids.delete(event.key)
                else ids.set(event.key, event.value.id)
              }
            },
            onSourceError(error) {
              failure = error.message
            },
          })
          await flushPromises()
        }
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error)
      }
      observe(`provider requests`, requests)
      const observedIds = live?.toArray.map(({ id }) => id) ?? [...ids.values()]
      observe(
        `result`,
        failure === undefined
          ? receiver === `effect` || shape === `plain unbounded`
            ? observedIds.sort((a, b) => a - b)
            : observedIds
          : { failure },
      )
      const authored = getQueryIR(author(new Query()))
      const functional = shape.startsWith(`projected functional`)
      const nested = shape.startsWith(`projected nested`)
      const outputFields =
        authored.from.type === `queryRef`
          ? Object.keys(authored.from.query.select ?? {})
          : []
      const spread = outputFields.findIndex((field) =>
        field.startsWith(`__SPREAD_SENTINEL__`),
      )
      const rank = outputFields.indexOf(`rank`)
      const spreadShape =
        spread < 0
          ? undefined
          : rank < 0
            ? `projected spread unbounded`
            : rank > spread
              ? `projected spread explicit override unbounded`
              : rows.some((row) => !Reflect.has(row, `rank`))
                ? `projected spread optional override unbounded`
                : `projected spread implicit override unbounded`
      const authoredFunctional =
        authored.from.type === `queryRef` &&
        authored.from.query.fnSelect !== undefined
      const leading = authored.orderBy?.[0]?.expression
      const authoredNested =
        authored.from.type === `queryRef` &&
        authored.from.query.select !== undefined &&
        leading?.type === `ref` &&
        (shape === `projected nested record unbounded`
          ? leading.path.length === 2 && leading.path[1] === `nested`
          : leading.path.length === 3)
      if (
        startedCold &&
        (requests.length > 0 ||
          (zeroWindow &&
            authored.limit === 0 &&
            (receiver === `effect`
              ? effect !== undefined && !effect.disposed
              : live?.status === `ready`))) &&
        (authored.orderBy === undefined) === (shape === `plain unbounded`) &&
        functional === authoredFunctional &&
        nested === authoredNested &&
        (shape !== `computed only unbounded` || leading?.type === `func`) &&
        (shape !== `stored nested unbounded` ||
          (leading?.type === `ref` &&
            leading.path[1] === `nested` &&
            leading.path[2] === `rank`)) &&
        (shape.startsWith(`projected spread`) ? shape : undefined) ===
          spreadShape
      )
        observe(`reach`, `${shape}/${receiver}`)
    }, [
      () => live?.cleanup(),
      () => effect?.dispose(),
      () => source.cleanup(),
      () => warning.mockRestore(),
    ])
  },
  check({ required }, trace, expected) {
    const requests = trace.find(
      ({ checkpoint }) => checkpoint === `provider requests`,
    )?.value as ReadonlyArray<ProviderOrderObservation> | undefined
    const first = requests?.[0]
    if (
      !requests ||
      (!first && !expected.zeroWindow) ||
      (first &&
        (first.where !== expected.filtered ||
          (expected.filtered &&
            JSON.stringify(first.whereIds) !==
              JSON.stringify(expected.filterIds)) ||
          first.offset !== 0 ||
          first.cursor ||
          (expected.requiresStoredOrder && first.order.length === 0))) ||
      // Subsequent requests can complete a finite first page. Readiness
      // owes the full result, regardless of the first page's width.
      (first &&
        first.limit !== null &&
        (!expected.bounded ||
          !Number.isSafeInteger(first.limit) ||
          first.limit < (expected.zeroWindow ? 0 : 1))) ||
      requests.some(({ order, limit, offset, cursor }) =>
        order.length === 0
          ? (limit !== null && !(expected.zeroWindow && limit === 0)) ||
            offset !== 0 ||
            cursor
          : expected.localOrder ||
            JSON.stringify(order) !== JSON.stringify(expected.storedOrder),
      )
    )
      return violation(
        `provider order`,
        `The cold adapter received a request that does not represent the authored stored order.`,
        providerOrderLaw,
        { actual: requests, expected },
      )
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `result`,
    )?.value
    if (JSON.stringify(actual) !== JSON.stringify(expected.ids))
      return violation(
        `cold order result`,
        `The public result disagreed with the full provider relation.`,
        providerOrderLaw,
        { actual, expected: expected.ids },
      )
    return trace.some(
      ({ checkpoint, value }) => checkpoint === `reach` && value === required,
    )
      ? pass
      : violation(
          `cold acquisition`,
          `The history did not reach a real load from an empty source.`,
          providerOrderLaw,
        )
  },
  calibrations: [
    ...providerOrderConstructions.map(({ name }) => ({
      name: `${name}: rejects missing cold acquisition`,
      law: providerOrderLaw,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
    ...providerOrderReceivers.map((receiver) => ({
      name: `${receiver}: rejects a row from a zero-width window`,
      law: providerOrderLaw,
      history: { constructed: `stored zero window/${receiver}/0` },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) =>
          entry.checkpoint === `result` ? { ...entry, value: [1] } : entry,
        ),
    })),
    ...providerOrderReceivers.map((receiver) => ({
      name: `${receiver}: rejects losing the authored source predicate`,
      law: providerOrderLaw,
      history: { constructed: `stored filtered unbounded/${receiver}/0` },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) =>
          entry.checkpoint === `provider requests`
            ? {
                ...entry,
                value: (
                  entry.value as ReadonlyArray<ProviderOrderObservation>
                ).map((request, index) =>
                  index === 0
                    ? { ...request, where: false, whereIds: [1, 2, 3] }
                    : request,
                ),
              }
            : entry,
        ),
    })),
    {
      name: `rejects discarding order from a direct unlimited demand`,
      law: providerOrderLaw,
      history: { constructed: `stored unbounded/collection/0` },
      corrupt: (trace) =>
        trace.map((entry) => {
          if (entry.checkpoint !== `provider requests`) return entry
          const requests =
            entry.value as ReadonlyArray<ProviderOrderObservation>
          return {
            ...entry,
            value: requests.map((request) => ({ ...request, order: [] })),
          }
        }),
    },
    {
      name: `rejects a wrong stored provider term with the right field count`,
      law: providerOrderLaw,
      history: { constructed: `stored bounded/collection/0` },
      corrupt: (trace) =>
        trace.map((entry) => {
          if (entry.checkpoint !== `provider requests`) return entry
          const requests = entry.value as Array<{
            order: Array<Record<string, unknown>>
          }>
          const wrong = {
            path: [`id`],
            direction: `asc`,
            nulls: `last`,
            stringSort: `lexical`,
          }
          return {
            ...entry,
            value: [...requests, { ...requests[0], order: [wrong, wrong] }],
          }
        }),
    },
  ],
})

/** The order belongs to its lexical source. An unrelated provider may load
 * all matching rows but cannot receive another source's order, even though
 * both streams feed the same unbounded join. */
const providerRoutingOwners = [`root`, `peer`] as const
const providerRoutingShapes = [
  ...providerRoutingOwners,
  `peer inherited collation`,
  `bounded result union`,
] as const
type ProviderRoutingOwner = (typeof providerRoutingOwners)[number]
type ProviderRoutingHistory = {
  shape: (typeof providerRoutingShapes)[number]
  receiver: (typeof providerOrderReceivers)[number]
  rank: number
  direction: `asc` | `desc`
  skipFirst: boolean
}
const providerRoutingStates = providerRoutingShapes.flatMap((shape) =>
  providerOrderReceivers.map((receiver) => ({
    shape,
    receiver,
    state: `${shape}/${receiver}`,
  })),
)
const requiredProviderRouting = new WeakMap<ProviderRoutingHistory, string>()
const providerRoutingLaw = `A stored order hint may reach only the provider for its authored lexical source. Implicit string collation follows the first source's default. Bounded acquisition must cover enough eligible rows for the authored window. Full acquisition remains valid for either source.`
const providerRoutingConstructions = providerRoutingStates.flatMap(
  ({ shape, receiver, state }) =>
    Array.from({ length: 5 }, (_, index) => ({
      name: `${state}/${index}`,
      enters: [state],
      build(sample: ProviderRoutingHistory) {
        const history = { ...sample, shape, receiver }
        requiredProviderRouting.set(history, state)
        return history
      },
    })),
)

oracleProperty({
  id: `index-suggestion.provider-order-source-routing`,
  law: {
    statement: providerRoutingLaw,
    authority: `Live-query ARCHITECTURE.md, lexical source identity and provider hint admission, and LoadSubsetOptions.orderBy's ordering over the adapter's own stored rows.`,
    limits: `A cold two-source inner join or a full join whose input is a two-branch result union, through Collection and Effect. Each provider has a distinct rank field. A peer text rank crosses lexical root and locale peer defaults. A bounded window skips zero or one eligible rows while an unmatched peer ranks before its first match. Checks emitted terms and joined membership or order.`,
  },
  owns: [
    `src/query/live/utils.ts#computeSubscriptionOrderByHints`,
    `src/query/live/collection-subscriber.ts#CollectionSubscriber.subscribeToMatchingChanges`,
    `src/query/effect.ts#EffectPipelineRunner.buildSubscriptionOptions`,
  ],
  histories: {
    arbitrary: fc.record({
      shape: fc.constantFrom(...providerRoutingShapes),
      receiver: fc.constantFrom(...providerOrderReceivers),
      rank: fc.integer({ min: -20, max: 20 }),
      direction: fc.constantFrom(`asc` as const, `desc` as const),
      skipFirst: fc.boolean(),
    }),
    runs: 12,
    fixedSeeds: [2326],
    states: providerRoutingStates.map(({ state }) => state),
    constructed: providerRoutingConstructions,
  },
  resolve(history) {
    const { rank, shape } = history
    const owner: ProviderRoutingOwner = shape === `root` ? `root` : `peer`
    const inherited = shape === `peer inherited collation`
    const bounded = shape === `bounded result union`
    return {
      ...history,
      owner,
      inherited,
      bounded,
      offset: bounded && history.skipFirst ? 1 : 0,
      rootRows: [
        { id: 2, rootRank: rank + 1 },
        { id: 1, rootRank: rank },
        { id: 3, rootRank: rank + 2 },
      ],
      peerRows: [
        { id: 1, peerRank: inherited ? `${rank}:Z` : rank + 1 },
        {
          id: 4,
          peerRank: inherited
            ? `${rank}:b`
            : bounded && history.direction === `asc`
              ? rank - 1
              : rank + 2,
        },
        { id: 2, peerRank: inherited ? `${rank}:a` : rank },
      ],
      required:
        requiredProviderRouting.get(history) ?? `${shape}/${history.receiver}`,
    }
  },
  model({ owner, receiver, direction, rootRows, peerRows, bounded, offset }) {
    const peers = new Map(peerRows.map((peer) => [peer.id, peer.peerRank]))
    const matched = rootRows.filter(({ id }) => peers.has(id))
    const rank = (row: (typeof matched)[number]) =>
      owner === `root` ? row.rootRank : peers.get(row.id)!
    const orderedIds = matched
      .sort((left, right) => {
        const a = rank(left)
        const b = rank(right)
        // The first source uses lexical order. It puts Z before a even when
        // the peer's locale default ranks the same two values in reverse.
        const difference = Number(a > b) - Number(a < b)
        return direction === `asc` ? difference : -difference
      })
      .map(({ id }) => id)
    const ids = bounded ? orderedIds.slice(offset, offset + 1) : orderedIds
    if (receiver === `effect`) ids.sort((a, b) => a - b)
    return {
      ids,
      terms: [
        {
          path: [owner === `root` ? `rootRank` : `peerRank`],
          direction,
          nulls: `last`,
          stringSort: `lexical`,
        },
        {
          path: [`id`],
          direction: `asc`,
          nulls: `last`,
          stringSort: `lexical`,
        },
      ],
    }
  },
  async driver(
    {
      shape,
      owner,
      inherited,
      receiver,
      direction,
      rootRows,
      peerRows,
      bounded,
      offset,
    },
    observe,
  ) {
    const ledgers: Record<
      ProviderRoutingOwner,
      Array<ProviderOrderObservation>
    > = { root: [], peer: [] }
    const roots = createColdOrderSource(
      `routing-root`,
      rootRows,
      [`id`, `rootRank`],
      ledgers.root,
    )
    const peers = createColdOrderSource(
      `routing-peer`,
      peerRows,
      [`id`, `peerRank`],
      ledgers.peer,
      inherited ? { stringSort: `locale`, locale: `en-US` } : undefined,
    )
    const authoredCollation = inherited
      ? {}
      : { stringSort: `lexical` as const }
    const author = (q: InitialQueryBuilder) => {
      if (bounded) {
        const firstBranch = q
          .from({ first: roots })
          .where(({ first }) => eq(first.id, 1))
          .select(({ first }) => ({ rootId: first.id }))
        const secondBranch = q
          .from({ second: roots })
          .where(({ second }) => eq(second.id, 2))
          .select(({ second }) => ({ rootId: second.id }))
        return q
          .unionAll(firstBranch, secondBranch)
          .fullJoin({ peer: peers }, ({ rootId, peer }) => eq(rootId, peer.id))
          .where(({ rootId }) => gt(rootId, 0))
          .orderBy(({ peer }) => peer.peerRank, {
            direction,
            nulls: `last`,
            ...authoredCollation,
          })
          .orderBy(({ peer }) => peer.id, {
            direction: `asc`,
            nulls: `last`,
            ...authoredCollation,
          })
          .offset(offset)
          .limit(1)
          .select(({ rootId }) => ({ id: coalesce(rootId, 0) }))
      }
      return q
        .from({ root: roots })
        .innerJoin({ peer: peers }, ({ root, peer }) => eq(root.id, peer.id))
        .orderBy(
          ({ root, peer }) =>
            owner === `root` ? root.rootRank : peer.peerRank,
          {
            direction,
            nulls: `last`,
            ...authoredCollation,
          },
        )
        .orderBy(({ root, peer }) => (owner === `root` ? root.id : peer.id), {
          direction: `asc`,
          nulls: `last`,
          ...authoredCollation,
        })
        .select(({ root }) => ({ id: root.id }))
    }
    const construct = () => createLiveQueryCollection(author)
    let live: ReturnType<typeof construct> | undefined
    let effect: ReturnType<typeof createEffect> | undefined
    const ids = new Map<string | number, number>()
    let failure: string | undefined
    const warning = vi.spyOn(console, `warn`).mockImplementation(() => {})
    await withOracleCleanup(async () => {
      await Promise.all([roots.stateWhenReady(), peers.stateWhenReady()])
      const cold = roots.size === 0 && peers.size === 0
      try {
        if (receiver === `collection`) {
          live = construct()
          await live.preload()
        } else {
          effect = createEffect<{ id: number }>({
            query: author,
            onBatch(events) {
              for (const event of events) {
                if (event.type === `exit`) ids.delete(event.key)
                else ids.set(event.key, event.value.id)
              }
            },
            onSourceError(error) {
              failure = error.message
            },
          })
          await flushPromises()
        }
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error)
      }
      observe(`provider ledgers`, ledgers)
      observe(
        `result`,
        failure === undefined
          ? (live?.toArray.map(({ id }) => id) ??
              [...ids.values()].sort((a, b) => a - b))
          : { failure },
      )
      const authored = getQueryIR(author(new Query()))
      const terms = authored.orderBy ?? []
      if (
        cold &&
        ledgers.root.length > 0 &&
        ledgers.peer.length > 0 &&
        (authored.from.type === `unionAll` && authored.limit === 1) ===
          bounded &&
        terms.length === 2 &&
        terms.every(
          ({ compareOptions }) =>
            compareOptions.stringSort === authoredCollation.stringSort,
        ) &&
        roots.compareOptions.stringSort === `lexical` &&
        peers.compareOptions.stringSort === (inherited ? `locale` : `lexical`)
      )
        observe(`reach`, `${shape}/${receiver}`)
    }, [
      () => live?.cleanup(),
      () => effect?.dispose(),
      () => roots.cleanup(),
      () => peers.cleanup(),
      () => warning.mockRestore(),
    ])
  },
  check({ owner, required, bounded }, trace, expected) {
    const ledgers = trace.find(
      ({ checkpoint }) => checkpoint === `provider ledgers`,
    )?.value as
      | Record<ProviderRoutingOwner, ReadonlyArray<ProviderOrderObservation>>
      | undefined
    for (const provider of providerRoutingOwners) {
      const requests = ledgers?.[provider]
      if (
        !requests?.length ||
        requests.some(
          ({ order, limit, offset, cursor }) =>
            (limit !== null &&
              (!bounded ||
                provider !== owner ||
                order.length === 0 ||
                limit < 1)) ||
            offset !== 0 ||
            cursor ||
            (order.length > 0 &&
              (provider !== owner ||
                JSON.stringify(order) !== JSON.stringify(expected.terms))),
        )
      )
        return violation(
          `source hint routing`,
          `A provider received an order owned by another lexical source or mismatched its authored terms.`,
          providerRoutingLaw,
          {
            actual: { provider, ledgers },
            expected: { owner, order: expected.terms },
          },
        )
    }
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `result`,
    )?.value
    if (JSON.stringify(actual) !== JSON.stringify(expected.ids))
      return violation(
        `routed order result`,
        `The joined result disagreed with the independently sorted matching rows.`,
        providerRoutingLaw,
        { actual, expected: expected.ids },
      )
    return trace.some(
      ({ checkpoint, value }) => checkpoint === `reach` && value === required,
    )
      ? pass
      : violation(
          `cold routing`,
          `The history did not load both initially empty providers.`,
          providerRoutingLaw,
        )
  },
  calibrations: [
    ...providerRoutingConstructions.map(({ name }) => ({
      name: `${name}: rejects missing cold routing`,
      law: providerRoutingLaw,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
    {
      name: `rejects a well-formed hint received by the wrong lexical provider`,
      law: providerRoutingLaw,
      history: { constructed: `peer/collection/0` },
      corrupt: (trace) =>
        trace.map((entry) => {
          if (entry.checkpoint !== `provider ledgers`) return entry
          const requests = entry.value as Record<
            ProviderRoutingOwner,
            Array<ProviderOrderObservation>
          >
          const leaked = {
            ...requests.root[0],
            order: [
              {
                path: [`peerRank`],
                direction: `asc`,
                nulls: `last`,
                stringSort: `lexical`,
              },
            ],
          }
          return {
            ...entry,
            value: { ...requests, root: [...requests.root, leaked] },
          }
        }),
    },
  ],
})
