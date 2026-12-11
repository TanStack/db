import { fc } from '@fast-check/vitest'
import { beforeAll, describe, expect, vi } from 'vitest'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
  rejectAt,
} from '../oracle-assertion-adapter.js'
import {
  oracleProperty,
  oracleRuns,
  pass,
  violation,
} from '../oracle-config.js'
import { createCollection } from '../../src/collection/index.js'
import { withOracleCleanup } from '../utils.js'
import { describeOracleCleanupError } from '../oracle-cleanup.js'
import { selectWithSuggestedIndex } from '../index-advice-example-support.js'
import { createDeferred } from '../../src/deferred.js'
import {
  SetWindowFindOneLimitError,
  SetWindowRequiresOrderByError,
} from '../../src/errors.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { PropRef } from '../../src/query/ir.js'
import {
  Query,
  and,
  coalesce,
  createLiveQueryCollection,
  eq,
  groupKeys,
  gte,
  inArray,
  include,
  lte,
  materialize,
  subtract,
  toArray,
} from '../../src/query/index.js'
import { evaluateReferenceExpression } from '../reference-expression-oracle.js'
import { requiredIncludesObservations } from './includes-state-observations.js'
import { registerIncludesProperty } from './includes-registration-oracle.js'
import { createControlledCollection } from './includes-oracle-helpers.js'
import {
  cleanupAfterOracle,
  noPrimaryFailure,
} from './includes-functional-projection-support.js'
import {
  countSourceWork,
  createSourceCollection,
  expectSourceWorkBound,
  expectedResult,
  noFillers,
  observeWork,
  runCleanups,
} from './includes-work-counter-support.js'
import {
  WINDOW_RUNS,
  expectPayloadValue,
  payloadExamples,
  windowCase,
} from './includes-work-counter-model-oracle.js'
import type { Observation } from '../oracle-config.js'
import type { IndexAdviceSelection } from '../index-advice-example-support.js'
import type {
  ChildForm,
  WindowCase,
  WindowChild,
  WindowGrandchild,
  WindowParent,
} from './includes-work-counter-model-oracle.js'
import type { Collection } from '../../src/collection/index.js'
import type { InitialQueryBuilder } from '../../src/query/builder/index.js'
import type { LoadSubsetOptions } from '../../src/types.js'
import type { Context, QueryBuilder } from '../../src/query/index.js'
import type {
  SourceWork,
  WorkObservation,
} from './includes-work-counter-support.js'

/**
 * Whole-row equality compares the references exposed by the Collection.
 * Index creation proves no applicability: an index built from stored rows
 * can hold different identities from the exposed rows. All index modes owe
 * the same include and snapshot. The eager BTree advisor also owes useful
 * acquisition work. A whole-row BTree over stored rows cannot serve this
 * predicate, so creating it would charge setup and space for no usable lookup.
 * A scan may report its work, but recommending that BTree gives the caller
 * no way to improve the lookup.
 */
const wholeRowIndexModes = [`automatic`, `explicit`, `no index`] as const
type WholeRowIndexHistory = {
  indexing: (typeof wholeRowIndexModes)[number]
  matching: boolean
  key: number
}
const wholeRowIndexState = ({
  indexing,
  matching,
}: Pick<WholeRowIndexHistory, `indexing` | `matching`>) =>
  `${indexing}, ${matching ? `same reference` : `distinct reference`}`
const wholeRowIndexCases = wholeRowIndexModes.flatMap((indexing) =>
  [false, true].map((matching) => ({ indexing, matching })),
)
const requiredWholeRowIndex = new WeakMap<WholeRowIndexHistory, string>()
const wholeRowIndexLaw = `Whole-row equality preserves reference identity in a correlated include and a Collection snapshot under every index choice. The planner neither builds an index that misses the published row nor recommends indexing when that cannot help.`
oracleProperty({
  id: `includes-work.whole-row-index`,
  law: {
    statement: wholeRowIndexLaw,
    authority: `Live-query ARCHITECTURE.md, Identity and Physical planning and work. Objects compare by reference. Collection autoIndex applies to simple indexable expressions, and the lazy-demand fallback advises how to obtain an applicable index.`,
    limits: `One eager parent and one on-demand child with a stable published row reference. Observe preload, a direct Collection snapshot, BTree registrations, and index advice across automatic, explicit, and absent indexes.`,
  },
  owns: [
    `src/query/compiler/index.ts#compileQueryInternal`,
    `src/indexes/auto-index.ts#ensureIndexForField`,
    `src/utils/index-optimization.ts#findIndexForField`,
    `src/query/live/subset-demand-controller.ts#SubsetDemandController.warnUnoptimized`,
  ],
  histories: {
    arbitrary: fc.record({
      indexing: fc.constantFrom(...wholeRowIndexModes),
      matching: fc.boolean(),
      key: fc.integer({ min: 0, max: 100 }),
    }),
    runs: 8,
    fixedSeeds: [2326],
    states: wholeRowIndexCases.map(wholeRowIndexState),
    constructed: wholeRowIndexCases.flatMap((scenario) =>
      Array.from({ length: 5 }, (_, i) => ({
        name: `${wholeRowIndexState(scenario)}/${i}`,
        enters: [wholeRowIndexState(scenario)],
        build(sample: WholeRowIndexHistory) {
          const history = { ...sample, ...scenario }
          requiredWholeRowIndex.set(history, wholeRowIndexState(scenario))
          return history
        },
      })),
    ),
  },
  resolve(history) {
    return { ...history, required: requiredWholeRowIndex.get(history) }
  },
  model({ matching, key }) {
    const keys = matching ? [`child-${key}`] : []
    return {
      preload: [{ id: `parent`, keys }],
      snapshot: keys,
      unusableIndexes: 0,
      indexAdvice: [],
    }
  },
  async driver({ indexing, matching, key }, observe) {
    const id = `child-${key}`
    let chosen: { id: string } | undefined
    let requestedExactIdentity = false
    let phase = `preload`
    const lookups: Array<{
      phase: string
      operation: string
      choseReference: boolean
      keys: Array<string>
    }> = []
    class ObservedIndex extends BTreeIndex<string> {
      override lookup(
        operation: Parameters<BTreeIndex<string>[`lookup`]>[0],
        value: unknown,
      ): Set<string> {
        const result = super.lookup(operation, value)
        lookups.push({
          phase,
          operation,
          choseReference:
            value === chosen ||
            (Array.isArray(value) && value.includes(chosen)),
          keys: [...result].sort(),
        })
        return result
      }
    }
    const children = createCollection<{ id: string }, string>({
      id: `whole-row-index-child`,
      getKey: (row) => row.id,
      autoIndex: indexing === `automatic` ? `eager` : `off`,
      defaultIndexType: ObservedIndex,
      syncMode: `on-demand`,
      sync: {
        sync({ begin, write, commit, markReady }) {
          begin()
          write({ type: `insert`, value: { id } })
          commit()
          markReady()
          return {
            loadSubset({ where }) {
              if (where && chosen) {
                requestedExactIdentity ||=
                  evaluateReferenceExpression(where, chosen) === true &&
                  evaluateReferenceExpression(where, { ...chosen }) !== true
              }
              return true
            },
          }
        },
      },
    })
    const warnings = vi.spyOn(console, `warn`).mockImplementation(() => {})
    const cleanup: Array<() => unknown> = [
      () => children.cleanup(),
      () => warnings.mockRestore(),
    ]
    await withOracleCleanup(async () => {
      children.startSyncImmediate()
      const exposed = children.get(id)
      if (!exposed) throw new Error(`The fixture did not publish its child row`)
      chosen = matching ? exposed : { ...exposed }
      const parents = createSourceCollection(`whole-row-index-parent`, [
        { id: `parent`, chosen },
      ])
      cleanup.unshift(() => parents.cleanup())
      if (indexing === `explicit`) children.createIndex((row) => row)
      const wholeRowIndexes = () =>
        children
          .getIndexMetadata()
          .filter(
            ({ expression }) =>
              expression.type === `ref` && expression.path.length === 0,
          )
          .map(({ indexId }) => indexId)
      const before = new Set(wholeRowIndexes())
      const live = createLiveQueryCollection((q) =>
        q.from({ parent: parents }).select(({ parent }) => ({
          id: parent.id,
          children: toArray(
            q
              .from({ child: children })
              .where(({ child }) => eq(child, parent.chosen))
              .select(({ child }) => ({ id: child.id })),
          ),
        })),
      )
      cleanup.unshift(() => live.cleanup())
      await live.preload()
      observe(
        `preload`,
        live.toArray.map((row) => ({
          id: row.id,
          keys: row.children.map((child) => child.id).sort(),
        })),
      )
      phase = `snapshot`
      const snapshot = children.currentStateAsChanges({
        where: inArray(new PropRef([]), [chosen]),
      })
      observe(`snapshot`, snapshot?.map(({ key: rowKey }) => rowKey).sort())
      observe(`lookup evidence`, [...lookups])
      // A future index can serve this path if it preserves the public
      // reference. Charge work only for a new index that misses that row.
      const unusableIndexes = wholeRowIndexes().filter((indexId) => {
        if (before.has(indexId)) return false
        return !children.indexes.get(indexId)?.lookup(`in`, [exposed]).has(id)
      })
      observe(`whole-row index work`, unusableIndexes.length)
      observe(
        `whole-row index advice`,
        warnings.mock.calls
          .map(([message]) => String(message))
          .filter(
            (message) =>
              message.includes(`[${children.id}]`) &&
              /requires an index|createIndex|autoIndex/.test(message),
          ),
      )
      if (
        requestedExactIdentity &&
        children.get(id) === exposed &&
        before.size === (indexing === `explicit` ? 1 : 0)
      )
        observe(`reach`, wholeRowIndexState({ indexing, matching }))
    }, cleanup)
  },
  check({ indexing, matching, required }, trace, expected) {
    const reached = trace.some(
      ({ checkpoint, value }) =>
        checkpoint === `reach` &&
        value === (required ?? wholeRowIndexState({ indexing, matching })),
    )
    if (!reached)
      return violation(
        `whole-row demand`,
        `The fixture did not request the stable reference promised by the history.`,
        wholeRowIndexLaw,
      )
    const lookups = trace.find(
      ({ checkpoint }) => checkpoint === `lookup evidence`,
    )?.value
    for (const checkpoint of [`preload`, `snapshot`] as const) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(expected[checkpoint]))
        return violation(
          `whole-row ${checkpoint}`,
          `The index choice changed the reference-equality result.`,
          wholeRowIndexLaw,
          {
            expected: expected[checkpoint],
            actual: { rows: actual, lookups },
          },
        )
    }
    const indexWork = trace.find(
      ({ checkpoint }) => checkpoint === `whole-row index work`,
    )?.value
    if (indexWork !== expected.unusableIndexes)
      return violation(
        `whole-row index work`,
        `The query built a stored-row BTree that cannot serve published-reference equality.`,
        wholeRowIndexLaw,
        { actual: indexWork, expected: expected.unusableIndexes },
      )
    const advice = trace.find(
      ({ checkpoint }) => checkpoint === `whole-row index advice`,
    )?.value
    if (JSON.stringify(advice) !== JSON.stringify(expected.indexAdvice))
      return violation(
        `whole-row index advice`,
        `The fallback recommends an index that cannot serve the published row.`,
        wholeRowIndexLaw,
        { actual: advice, expected: expected.indexAdvice },
      )
    return pass
  },
  calibrations: [
    ...wholeRowIndexCases.map((scenario) => ({
      name: `${wholeRowIndexState(scenario)}: rejects missing whole-row reach`,
      law: wholeRowIndexLaw,
      history: { constructed: `${wholeRowIndexState(scenario)}/0` },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
    {
      name: `rejects an unusable eager index registration`,
      law: wholeRowIndexLaw,
      history: { constructed: `automatic, same reference/0` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `whole-row index work`
            ? { ...entry, value: 1 }
            : entry,
        ),
    },
    {
      name: `rejects inapplicable index advice`,
      law: wholeRowIndexLaw,
      history: { constructed: `no index, same reference/0` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `whole-row index advice`
            ? { ...entry, value: [`createIndex`] }
            : entry,
        ),
    },
  ],
})

/**
 * # Does unrelated source size increase correlated include work?
 *
 * Correct rows are not enough for a pushed-down include. An implementation can
 * return the right tree after scanning or delivering every unrelated source
 * row. This oracle protects a bounded work law for indexed correlations:
 *
 * 1. The query returns the complete expected nested result.
 * 2. Adding unmatched link rows does not increase source delivery or reads.
 * 3. Adding indexed join targets does not increase source delivery or reads.
 * 4. Without the target join, unrelated rows at every level still add no work.
 *
 * The reference is relational. It compares each scaled fixture with the same
 * query on a minimal baseline. Exact baseline counts prove that the intended
 * source path ran. The scaled relation, not elapsed time, states the work law.
 * Counters observe both delivered changes and Collection reads so filtering
 * cannot hide a scan through those read methods.
 *
 * The input grammar varies an integer filler count from 1 through 24. Zero is
 * the ablated baseline; negative and fractional counts are invalid fixture
 * sizes. Joined queries vary unrelated links and join targets separately.
 * The join-free query grows every source together. Counts 1, 2, and 3 cover the
 * smallest valid boundary, 24 covers the upper bound, and fixed and random
 * campaigns sample the range.
 *
 * The boundary conditions matter. Collections preload before they receive
 * B-tree indexes. Filler rows never match a selected route. This suite checks
 * source delivery and Collection reads at the preload checkpoint; it does not
 * promise a general runtime bound, count internal index traversal, or cover
 * providers that ignore local indexes.
 */

let nextCollectionId = 0
const joinedBaselineWork: SourceWork = {
  terms: { delivered: 3, examined: 3 },
  meanings: { delivered: 1, examined: 1 },
  groups: { delivered: 1, examined: 1 },
  links: { delivered: 2, examined: 2 },
}

const joinFreeBaselineWork: SourceWork = {
  terms: { delivered: 1, examined: 1 },
  meanings: { delivered: 1, examined: 1 },
  groups: { delivered: 1, examined: 1 },
  links: { delivered: 2, examined: 2 },
}

let joinedBaselineObservation: WorkObservation
let joinFreeBaselineObservation: WorkObservation

async function expectCorrelatedJoinWorkBound(
  fillerCount: number,
): Promise<void> {
  const baseline = joinedBaselineObservation
  const scaled = await observeWork({
    filler: {
      terms: 0,
      meanings: 0,
      groups: 0,
      links: fillerCount,
    },
    joinTargets: true,
  })
  oracleAssertion('includes work-counter-oracle comparison 112', () =>
    expect(baseline.result).toEqual(expectedResult({ joinTargets: true })),
  )
  oracleAssertion('includes work-counter-oracle comparison 113', () =>
    expect(scaled.result).toEqual(baseline.result),
  )
  oracleAssertion('includes work-counter-oracle comparison 116', () =>
    expectSourceWorkBound(scaled.sourceWork, baseline.sourceWork),
  )
  // Exact baseline counts establish the receiving path. They remain a reach
  // premise, separate from the scaled-work law comparison above.
  expect(baseline.sourceWork, `correlated join baseline work reach`).toEqual(
    joinedBaselineWork,
  )
}

async function expectJoinTargetWorkBound(fillerCount: number): Promise<void> {
  const baseline = joinedBaselineObservation
  const scaled = await observeWork({
    filler: {
      terms: fillerCount,
      meanings: 0,
      groups: 0,
      links: 0,
    },
    joinTargets: true,
  })

  oracleAssertion('includes work-counter-oracle comparison 131', () =>
    expect(baseline.result).toEqual(expectedResult({ joinTargets: true })),
  )
  oracleAssertion('includes work-counter-oracle comparison 132', () =>
    expect(scaled.result).toEqual(baseline.result),
  )
  oracleAssertion('includes work-counter-oracle comparison 134', () =>
    expectSourceWorkBound(scaled.sourceWork, baseline.sourceWork),
  )
  expect(baseline.sourceWork, `join-target baseline work reach`).toEqual(
    joinedBaselineWork,
  )
}

async function expectJoinFreeWorkBound(fillerCount: number): Promise<void> {
  const baseline = joinFreeBaselineObservation
  const scaled = await observeWork({
    filler: {
      terms: fillerCount,
      meanings: fillerCount,
      groups: fillerCount,
      links: fillerCount,
    },
    joinTargets: false,
  })

  oracleAssertion('includes work-counter-oracle comparison 149', () =>
    expect(baseline.result).toEqual(expectedResult({ joinTargets: false })),
  )
  oracleAssertion('includes work-counter-oracle comparison 150', () =>
    expect(scaled.result).toEqual(baseline.result),
  )
  oracleAssertion('includes work-counter-oracle comparison 152', () =>
    expectSourceWorkBound(scaled.sourceWork, baseline.sourceWork),
  )
  expect(baseline.sourceWork, `join-free baseline work reach`).toEqual(
    joinFreeBaselineWork,
  )
}

function campaigns(fixedSeed: number, property: string, runs = 6) {
  return [{ name: `fixed and random`, options: { runs, property, fixedSeed } }]
}

const correlatedLinksLaw = `A join preserves correlated source pushdown: unrelated joined-link fillers do not increase source work beyond the baseline bound.`
const joinTargetsLaw = `Indexed join-target growth keeps correlated source work flat.`
const joinFreeLaw = `Join-free correlated includes keep source work flat as unrelated fillers grow.`

describe(`includes deterministic work-counter oracle`, () => {
  beforeAll(async () => {
    const [joinedBaseline, joinFreeBaseline] = await Promise.all([
      observeWork({ filler: noFillers, joinTargets: true }),
      observeWork({ filler: noFillers, joinTargets: false }),
    ])
    joinedBaselineObservation = joinedBaseline
    joinFreeBaselineObservation = joinFreeBaseline
  })

  oracleProperty({
    id: `includes-work.correlated-links-fixed`,
    law: {
      statement: correlatedLinksLaw,
      authority: `Law 12 (work) and the physical planning and work contract in packages/db/src/query/live/ARCHITECTURE.md, stated at the start of this owner.`,
      limits: `The small filler boundary counts 1 to 3 and the joined-link range endpoint 24.`,
    },
    owns: [
      `src/collection/index.ts#createCollection`,
      `src/indexes/btree-index.ts`,
      `src/local-only.ts#localOnlyCollectionOptions`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
    ],
    histories: [
      ...[1, 2, 3].map((fillers) => ({
        name: `checks the work bound at the small filler boundary (${fillers})`,
        fillers,
      })),
      { name: `checks the joined-link filler range endpoint`, fillers: 24 },
    ],
    label: ({ name }) => name,
    resolve: (history) => ({ ...history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(correlatedLinksLaw, plan, observe, () =>
        expectCorrelatedJoinWorkBound(plan.fillers),
      ),
    check: forwardAssertionJudgment,
  })

  oracleProperty({
    id: `includes-work.join-targets-fixed`,
    law: {
      statement: joinTargetsLaw,
      authority: `Law 12 (work) and the physical planning and work contract in packages/db/src/query/live/ARCHITECTURE.md, stated at the start of this owner.`,
      limits: `The join-target filler range endpoints 1 and 24.`,
    },
    owns: [
      `src/collection/index.ts#createCollection`,
      `src/indexes/btree-index.ts`,
      `src/local-only.ts#localOnlyCollectionOptions`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
    ],
    histories: [1, 24],
    label: (fillers) => `checks join-target growth at filler count ${fillers}`,
    resolve: (fillers) => ({ fillers }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(joinTargetsLaw, plan, observe, () =>
        expectJoinTargetWorkBound(plan.fillers),
      ),
    check: forwardAssertionJudgment,
  })

  oracleProperty({
    id: `includes-work.join-free-fixed`,
    law: {
      statement: joinFreeLaw,
      authority: `Law 12 (work) and the physical planning and work contract in packages/db/src/query/live/ARCHITECTURE.md, stated at the start of this owner.`,
      limits: `The join-free filler range endpoints 1 and 24.`,
    },
    owns: [
      `src/collection/index.ts#createCollection`,
      `src/indexes/btree-index.ts`,
      `src/local-only.ts#localOnlyCollectionOptions`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
    ],
    histories: [1, 24],
    label: (fillers) => `checks join-free growth at filler count ${fillers}`,
    resolve: (fillers) => ({ fillers }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(joinFreeLaw, plan, observe, () =>
        expectJoinFreeWorkBound(plan.fillers),
      ),
    check: forwardAssertionJudgment,
  })

  for (const campaign of campaigns(1709, `includes-work.correlated-links`)) {
    registerIncludesProperty(
      [fc.integer({ min: 1, max: 24 })],
      {
        ...campaign.options,
        owns: [
          `src/collection/index.ts#createCollection`,
          `src/indexes/btree-index.ts`,
          `src/local-only.ts#localOnlyCollectionOptions`,
          `src/query/live-query-collection.ts#createLiveQueryCollection`,
        ],
      },
      `a join preserves correlated source pushdown (${campaign.name})`,
      (...args: Parameters<typeof expectCorrelatedJoinWorkBound>) => {
        return expectCorrelatedJoinWorkBound(...args)
      },
    )
  }

  for (const campaign of campaigns(170_900, `includes-work.join-targets`)) {
    registerIncludesProperty(
      [fc.integer({ min: 1, max: 24 })],
      {
        ...campaign.options,
        owns: [
          `src/collection/index.ts#createCollection`,
          `src/indexes/btree-index.ts`,
          `src/local-only.ts#localOnlyCollectionOptions`,
          `src/query/live-query-collection.ts#createLiveQueryCollection`,
        ],
      },
      `indexed join-target growth keeps source work flat (${campaign.name})`,
      (...args: Parameters<typeof expectJoinTargetWorkBound>) => {
        return expectJoinTargetWorkBound(...args)
      },
    )
  }

  for (const campaign of campaigns(17_090, `includes-work.join-free`)) {
    registerIncludesProperty(
      [fc.integer({ min: 1, max: 24 })],
      {
        ...campaign.options,
        owns: [
          `src/collection/index.ts#createCollection`,
          `src/indexes/btree-index.ts`,
          `src/local-only.ts#localOnlyCollectionOptions`,
          `src/query/live-query-collection.ts#createLiveQueryCollection`,
        ],
      },
      `join-free correlated includes keep source work flat (${campaign.name})`,
      (...args: Parameters<typeof expectJoinFreeWorkBound>) => {
        return expectJoinFreeWorkBound(...args)
      },
    )
  }
})

/**
 * # Does a parent window bound include work?
 *
 * An ordered parent query shows only the rows in its window. Law 12 of the
 * live-query architecture (Work) says irrelevant rows must not activate
 * unrelated routes. A parent row the window drops is irrelevant to the public
 * snapshot, so the route relation must not activate its bucket, and the
 * include must create no demand for its children. That holds with `distinct`,
 * which reads every parent row before the window, and after `setWindow`
 * narrows a parent that has only an `orderBy`, whether before or after the
 * live query starts. Only the parent's window answers `setWindow`; an include
 * child's own `orderBy` or `limit` must not take it over.
 *
 * A static parent filter (`eq` or `inArray` on the correlation field) may
 * create child demand before the query runs only when no top-K can drop the
 * rows it names: no enclosing query is windowed or a `findOne`, and either the
 * query is neither windowed nor a `findOne`, or it is a `findOne` that shows
 * one row for one named correlation value, with no `offset`, and offset 0 at
 * start if a window was requested before start. Any other window or `findOne`
 * can drop them, including a window `setWindow` requests later, so the static
 * demand must wait for the rows it shows. A `findOne` keeps its compiled limit
 * (1, or 0 for `.limit(0).findOne()`): `setWindow` throws
 * `SetWindowFindOneLimitError` for any other limit. A window is an ordered
 * view, so only an ordered `findOne` has a movable window; an unordered one
 * accepts only its compiled limit at offset 0.
 *
 * ## Model
 *
 * Parents have a rank and a group; children and their include correlate by
 * group, so parents of one group share one active bucket, and every child has
 * one grandchild. The model sorts the shown units by rank and takes the
 * window. A unit is a model-only abstraction: a parent row, or, with
 * `distinct`, one distinct (rank, group) pair, because the selected values
 * then omit the parent id and parents with equal rank and group collapse into
 * one public row. Ranks can tie, so the comparison accepts any member of the
 * tie group at the window edge: the rank sequence must match, every shown row
 * must be a unit with that rank, and no unit may appear twice. The parent is a
 * page (`offset` and `limit`), a `findOne` with or without an `offset`, or an
 * `orderBy` alone, whose window starts unbounded unless `setWindow` requests
 * one before start. Each shown row must carry its group's children in the
 * include form under test:
 *
 * - `materialize` and `collection` (a child Collection): every child;
 * - `ordered`: every child by `n`, descending, with the child's own `orderBy`;
 * - `limited`: the first two of those, with the child's own `limit`;
 * - `findOne`: the first of those, or none;
 * - `nested`: every child with its materialized grandchildren;
 * - `limited-nested`: the first two children with their grandchildren.
 *
 * ## Work
 *
 * The child source Collection is local or on demand. For an on-demand child,
 * the test's `loadSubset` handler stands in for both the sync adapter and the
 * provider: it serves each acquisition attempt from the model's rows by the
 * request data's predicate, keeps a ledger of sent rows, and forwards a later
 * change message only for a sent row or a row a served predicate matches.
 * Work is a model observation: the child rows the local source Collection
 * delivers to the query, or the rows the on-demand handler's acquisitions
 * serve, plus the grandchild rows the local grandchild source delivers.
 * Preload may load only the children of the shown rows' groups and the
 * grandchildren of the shown children. A step may newly load only the groups
 * of rows that entered the window and were not shown before it, the
 * grandchildren of children that entered an include, and the rows the step
 * itself writes, which a local subscription receives whether or not their
 * group is loaded. An on-demand child arrives only through an acquisition, so
 * that path shows routing even for rows the step writes. A query that routes
 * the row after the window, every row in an edge tie group, rows before the
 * window, rows `setWindow` dropped, or rows a static filter names fails.
 *
 * ## Recorded limit: transient top-K rows (#2151)
 *
 * While an index-backed parent top-K refills its window within one graph run,
 * after a held row moves out, a tie group at the window edge loads, or the
 * window moves forward, it can briefly hold a row outside the window it shows
 * once that acquisition completes, and that row's children load. The public
 * snapshot stays correct. A refill checkpoint is a model observation that
 * combines two production facts the harness cannot see directly, an ordered
 * acquisition and whether it completed within the graph run: the parent
 * Collection delivers more change batches to the query than the initial load
 * at preload, or than the step's own parent write. The generated campaigns
 * skip only the work bound at refill checkpoints and still check the rows.
 * Fixed regressions cover every known trace and allow exactly the one extra child row
 * each shows, and fixed forward moves allow none. Each generated campaign
 * counts the forward moves its own runs check strictly and requires some.
 *
 * ## Histories
 *
 * Histories insert parents (fresh, or copying an existing rank and group),
 * delete parents, move a parent's rank past every other rank, insert and
 * delete children, and move the parent window with `setWindow`, optionally
 * after a window requested before start. A static child filter on the
 * grandchild correlation field (the child id) may keep only some children.
 * Indexes exist before the live query starts, and every step completes before
 * it is checked.
 */
type WindowUnit = { key: string; rank: number; group: string }
type ShownRow = { key: string; rank: number; group: string; kids: unknown }
type ObservedKid = { id: string; grand?: Iterable<{ id: string }> }

// Only the outer ordered query owns a movable window. A findOne admits its
// compiled width, including zero. The driver checks the public receipt and
// rows after an accepted move and the synchronous Error of a rejected one.
const windowKinds = [
  'many',
  'ordered-many',
  'computed-many',
  'grouped-includes',
  'ordered-one',
  'unordered-one',
  'zero-one',
] as const
type WindowAdmissionKind = (typeof windowKinds)[number]
type WindowAdmission = {
  kind: WindowAdmissionKind
  offset: number | undefined
  limit: number | undefined
  size: number
}
const admissionWidth = (kind: WindowAdmissionKind) =>
  kind === 'many'
    ? undefined
    : kind === 'ordered-many' ||
        kind === 'computed-many' ||
        kind === 'grouped-includes'
      ? 2
      : kind === 'zero-one'
        ? 0
        : 1
const admissionRows = (size: number) =>
  Array.from({ length: size }, (_, rank) => ({ id: `row-${rank}`, rank }))
const admissionCase = fc.record({
  kind: fc.constantFrom(...windowKinds),
  offset: fc.option(fc.integer({ min: 0, max: 3 }), { nil: undefined }),
  limit: fc.option(fc.integer({ min: 0, max: 3 }), { nil: undefined }),
  size: fc.integer({ min: 2, max: 5 }),
})

oracleProperty({
  id: 'includes-work.window-admission',
  law: {
    statement:
      'The outer query admits only its own legal window, preserving its rows and bounds after a rejected request.',
    authority:
      'ARCHITECTURE.md, Atomic window publication and Physical planning and work.',
    limits:
      'Eager rows with distinct numeric ranks, plain and findOne queries, with omitted or small nonnegative bounds.',
  },
  owns: [
    'src/query/compiler/order-by.ts#processOrderBy',
    'src/query/live/collection-config-builder.ts#CollectionConfigBuilder.setWindow',
  ],
  histories: {
    arbitrary: admissionCase,
    runs: 40,
    fixedSeeds: [2137],
    states: windowKinds,
    constructed: windowKinds.map((kind) => ({
      name: kind,
      enters: [kind],
      build: (history: WindowAdmission) => ({
        ...history,
        kind,
        limit:
          kind === 'ordered-many' ||
          kind === 'computed-many' ||
          kind === 'grouped-includes'
            ? history.limit === 2 || history.limit === undefined
              ? 1
              : history.limit
            : history.limit,
      }),
    })),
  },
  resolve: (history) => history,
  model: (history) => {
    const width = admissionWidth(history.kind)
    const offset = history.offset ?? 0
    const single = width === 0 || width === 1
    const outcome =
      width === undefined || (history.kind === 'unordered-one' && offset > 0)
        ? 'requires-order'
        : single && history.limit !== undefined && history.limit !== width
          ? 'find-one-limit'
          : 'accepted'
    const impliedOffset = outcome === 'accepted' ? offset : 0
    const impliedLimit =
      outcome === 'accepted' ? (history.limit ?? width) : width
    const originalSize = history.kind === 'unordered-one' ? 1 : history.size
    return {
      outcome,
      window:
        impliedLimit === undefined
          ? undefined
          : { offset: impliedOffset, limit: impliedLimit },
      ids: admissionRows(originalSize)
        .slice(
          impliedOffset,
          impliedLimit === undefined ? undefined : impliedOffset + impliedLimit,
        )
        .map(({ id }) => id),
    }
  },
  driver: async (history, observe) => {
    const rows = createSourceCollection(
      'window admission rows',
      admissionRows(history.kind === 'unordered-one' ? 1 : history.size),
    )
    const construct = () =>
      createLiveQueryCollection((q) => {
        const root = q.from({ row: rows })
        if (history.kind === 'many') return root
        if (history.kind === 'unordered-one') return root.findOne()
        const ordered = root.orderBy(({ row }) =>
          history.kind === 'computed-many' ? subtract(row.rank, 0) : row.rank,
        )
        if (history.kind === 'grouped-includes')
          return ordered.limit(2).select(({ row }) => ({
            id: row.id,
            children: toArray(
              q
                .from({ child: rows })
                .where(({ child }) => eq(child.id, row.id))
                .orderBy(({ child }) => child.rank)
                .limit(1),
            ),
          }))
        if (history.kind === 'ordered-many' || history.kind === 'computed-many')
          return ordered.limit(2)
        return history.kind === 'zero-one'
          ? ordered.limit(0).findOne()
          : ordered.findOne()
      })
    let result: ReturnType<typeof construct> | undefined
    try {
      try {
        result = construct()
        await result.preload()
      } catch (error) {
        observe('initial readiness failure', {
          message: error instanceof Error ? error.message : String(error),
        })
        return
      }
      if (result.isReady()) observe('reach', history.kind)
      let outcome = 'accepted'
      let pending: true | Promise<void> | undefined
      try {
        pending = result.utils.setWindow({
          offset: history.offset,
          limit: history.limit,
        })
      } catch (error) {
        outcome =
          error instanceof SetWindowFindOneLimitError
            ? 'find-one-limit'
            : error instanceof SetWindowRequiresOrderByError
              ? 'requires-order'
              : 'other-error'
      }
      if (pending instanceof Promise) {
        try {
          await pending
        } catch {
          outcome = 'async rejection'
        }
      } else if (outcome === 'accepted' && pending !== true)
        outcome = 'missing receipt'
      observe('window receipt', {
        outcome,
        window: result.utils.getWindow(),
        ids: result.toArray.map(({ id }) => id),
      })
    } finally {
      await runCleanups([() => result?.cleanup(), () => rows.cleanup()])
    }
  },
  check: (_history, trace, expected) => {
    const failure = trace.find(
      ({ checkpoint }) => checkpoint === 'initial readiness failure',
    )
    if (failure)
      return violation(
        'initial readiness',
        'The authored query could not reach its initial window.',
        'outer window admission',
        { actual: failure.value, expected: `initial window readiness` },
      )
    const receipt = trace.find(
      ({ checkpoint }) => checkpoint === 'window receipt',
    )?.value
    return JSON.stringify(receipt) === JSON.stringify(expected)
      ? pass
      : violation(
          'window receipt',
          'window admission or retained rows differ',
          'outer window admission',
          {
            actual: receipt,
            expected,
          },
        )
  },
})

/** The rows the window may show: parents, or distinct (rank, group) pairs. */
function windowUnits(
  parents: Iterable<WindowParent>,
  distinct: boolean,
): Array<WindowUnit> {
  const units = new Map<string, WindowUnit>()
  for (const parent of parents) {
    const key = distinct ? `${parent.rank}|${parent.group}` : parent.id
    units.set(key, { key, rank: parent.rank, group: parent.group })
  }
  return [...units.values()]
}

/** A group's include value in the given form, from the model's rows. */
function modelKids(
  group: string,
  form: ChildForm,
  allChildren: ReadonlyMap<string, WindowChild>,
  grandchildren: ReadonlyMap<string, WindowGrandchild>,
  kept: ReadonlySet<string> | undefined,
): unknown {
  const children = new Map(
    [...allChildren].filter(([id]) => !kept || kept.has(id)),
  )
  const grandOf = (childId: string) =>
    [...grandchildren.values()]
      .filter((grandchild) => grandchild.childId === childId)
      .map((grandchild) => grandchild.id)
      .sort()
  const rows = [...children.values()].filter((child) => child.group === group)
  const byN = rows.sort((left, right) => right.n - left.n)
  if (form === `materialize` || form === `collection`) {
    return rows.map((child) => child.id).sort()
  }
  if (form === `nested`) {
    return rows
      .map((child) => ({ id: child.id, grand: grandOf(child.id) }))
      .sort((left, right) => left.id.localeCompare(right.id))
  }
  if (form === `limited-nested`) {
    return byN
      .slice(0, 2)
      .map((child) => ({ id: child.id, grand: grandOf(child.id) }))
  }
  if (form === `findOne`) return byN[0]?.id ?? null
  const ordered = byN.map((child) => child.id)
  return form === `limited` ? ordered.slice(0, 2) : ordered
}

/** The include value a shown row carries, in the model's representation. */
function observeKids(kids: unknown, form: ChildForm): unknown {
  if (form === `findOne`)
    return (kids as { id: string } | undefined)?.id ?? null
  const rows = [
    ...(form === `collection`
      ? (kids as { toArray: Array<ObservedKid> }).toArray
      : (kids as Iterable<ObservedKid>)),
  ]
  if (form === `nested` || form === `limited-nested`) {
    const withGrand = rows.map((row) => ({
      id: row.id,
      grand: [...(row.grand ?? [])].map((grandchild) => grandchild.id).sort(),
    }))
    return form === `nested`
      ? withGrand.sort((left, right) => left.id.localeCompare(right.id))
      : withGrand
  }
  const ids = rows.map((row) => row.id)
  return form === `materialize` || form === `collection` ? ids.sort() : ids
}

/**
 * An on-demand child source. Its provider serves each load from the model's
 * rows by the request's predicate, keeps a ledger of sent rows, and forwards
 * a later change only for a sent row or a row a served predicate matches.
 * `work` counts the rows its loads serve, not forwarded changes.
 */
function createOnDemandChildren<TChild extends WindowChild>(
  initial: Array<TChild>,
  automaticIndex = false,
) {
  const truth = new Map(initial.map((child) => [child.id, child]))
  const sent = new Set<string>()
  const wheres: Array<LoadSubsetOptions[`where`]> = []
  let work = 0
  let controls:
    | {
        begin: () => void
        write: (message: { type: `insert` | `delete`; value: TChild }) => void
        commit: () => unknown
      }
    | undefined
  const matches = (where: LoadSubsetOptions[`where`], row: TChild) =>
    where === undefined ||
    evaluateReferenceExpression(
      where as Parameters<typeof evaluateReferenceExpression>[0],
      row,
    ) === true
  const collection = createCollection<TChild, string>({
    id: `window-children-on-demand-${nextCollectionId++}`,
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    ...(automaticIndex
      ? { autoIndex: `eager` as const, defaultIndexType: BTreeIndex }
      : {}),
    startSync: true,
    sync: {
      sync: ({ begin, write, commit, markReady }) => {
        controls = { begin, write, commit }
        markReady()
        return {
          loadSubset: (options) => {
            wheres.push(options.where)
            const page = [...truth.values()].filter(
              (row) => !sent.has(row.id) && matches(options.where, row),
            )
            work += page.length
            if (page.length === 0) return true
            begin()
            for (const row of page) {
              sent.add(row.id)
              write({ type: `insert`, value: { ...row } })
            }
            commit()
            return true
          },
          unloadSubset: () => {},
        }
      },
    },
  })
  return {
    collection,
    work: () => work,
    servedKeys: () => [...sent].sort(),
    requestedGroups: () =>
      wheres.map((where) => [
        ...new Set(
          initial.filter((row) => matches(where, row)).map((row) => row.group),
        ),
      ]),
    change: (type: `insert` | `delete`, row: TChild) => {
      if (type === `insert`) truth.set(row.id, row)
      else truth.delete(row.id)
      const forward =
        type === `delete`
          ? sent.delete(row.id)
          : wheres.some((where) => matches(where, row))
      if (!forward) return
      if (type === `insert`) sent.add(row.id)
      controls!.begin()
      controls!.write({ type, value: row })
      controls!.commit()
    },
  }
}

// A named key can start static demand before the parent provider responds only
// for a one-row findOne with one named group and no authored offset. The
// explicit zero offset has the same final row but takes the ordinary route.
// A zero limit shows no parent, so it must create no static child demand.
const findOneDemandLaw = `A findOne starts static include demand for a sole named group with no authored offset. A zero limit creates no child demand. With multiple named groups or an authored offset it requests only the shown parent's group after the parent rows apply.`
const findOneDemandModes = [
  `one group without offset`,
  `two groups without offset`,
  `one group with explicit zero offset`,
  `one group with zero limit`,
] as const
type FindOneDemandMode = (typeof findOneDemandModes)[number]
type FindOneDemandHistory = {
  mode: FindOneDemandMode
  suffix: number
  firstGroupWins: boolean
}

const requiredFindOneMode = new WeakMap<FindOneDemandHistory, string>()

oracleProperty({
  id: `includes-work.find-one-static-demand`,
  law: {
    statement: findOneDemandLaw,
    authority: `Live-query ARCHITECTURE.md, Coherent publication, the findOne and static child demand rules.`,
    limits: `A top-level findOne with limit zero or one, zero or omitted authored offset, one or two named groups, and one child per group. Controlled on-demand adapters expose request groups before the first parent response and after preload.`,
  },
  owns: [
    `src/query/compiler/index.ts#compileQueryInternal`,
    `src/query/compiler/joins.ts#registerLazyDemandPlan`,
  ],
  histories: {
    arbitrary: fc.record({
      mode: fc.constantFrom(...findOneDemandModes),
      suffix: fc.integer({ min: 0, max: 100 }),
      firstGroupWins: fc.boolean(),
    }),
    runs: 12,
    fixedSeeds: [2326],
    states: findOneDemandModes,
    constructed: findOneDemandModes.flatMap((mode) =>
      Array.from({ length: 5 }, (_, index) => ({
        name: `${mode}/${index}`,
        enters: [mode],
        build: (sample: FindOneDemandHistory) => {
          const history = { ...sample, mode }
          requiredFindOneMode.set(history, mode)
          return history
        },
      })),
    ),
  },
  resolve(history) {
    const { mode, suffix, firstGroupWins } = history
    const groups = [`group-${suffix}`, `group-${suffix + 1}`]
    const rankedGroups = firstGroupWins ? groups : [...groups].reverse()
    return {
      mode,
      requiredMode: requiredFindOneMode.get(history),
      parents: rankedGroups.map((group, rank) => ({
        id: `parent-${suffix}-${rank}`,
        rank,
        group,
      })),
      children: groups.map((group, n) => ({ id: `child-${group}`, group, n })),
      namedGroups:
        mode === `two groups without offset` ? groups : groups.slice(0, 1),
    }
  },
  model({ mode, parents, children, namedGroups }) {
    // Public keys and ranks give the same order for this fixture. One parent
    // survives the named-group filter and the one-row selection.
    const winner = parents
      .filter(({ group }) => namedGroups.includes(group))
      .sort((a, b) => a.rank - b.rank)[0]!
    const empty = mode === `one group with zero limit`
    const requests = empty ? [] : [[winner.group]]
    return {
      held: {
        parentPending: empty ? null : true,
        requests: mode === `one group without offset` ? requests : [],
      },
      ready: {
        requests,
        rows: empty
          ? []
          : [
              {
                id: winner.id,
                kids: children
                  .filter(({ group }) => group === winner.group)
                  .map(({ id }) => id),
              },
            ],
      },
    }
  },
  async driver({ mode, parents, children, namedGroups }, observe) {
    const parentRequested = createDeferred<void>()
    const releaseParent = createDeferred<void>()
    const parentSource = createCollection<WindowParent, string>({
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      autoIndex: `eager`,
      defaultIndexType: BTreeIndex,
      sync: {
        sync({ begin, write, commit, markReady }) {
          markReady()
          return {
            async loadSubset({ where, limit, offset = 0, signal }) {
              parentRequested.resolve()
              await releaseParent.promise
              if (signal?.aborted) return
              const page = parents
                .filter(
                  (row) =>
                    !where || evaluateReferenceExpression(where, row) === true,
                )
                .slice(offset, limit === undefined ? undefined : offset + limit)
              begin()
              for (const value of page)
                if (!parentSource.has(value.id))
                  write({ type: `insert`, value })
              await commit()
            },
          }
        },
      },
    })
    const childSource = createOnDemandChildren(children)
    childSource.collection.createIndex((row) => row.group, {
      indexType: BTreeIndex,
    })
    const buildLive = () =>
      createLiveQueryCollection((q) => {
        const named = q
          .from({ parent: parentSource })
          .where(({ parent }) =>
            namedGroups.length === 1
              ? eq(parent.group, namedGroups[0])
              : inArray(parent.group, namedGroups),
          )
        const root =
          mode === `one group with explicit zero offset`
            ? named.orderBy(({ parent }) => parent.rank).offset(0)
            : mode === `one group with zero limit`
              ? named.limit(0)
              : named
        return root
          .select(({ parent }) => ({
            id: parent.id,
            kids: toArray(
              q
                .from({ child: childSource.collection })
                .where(({ child }) => eq(child.group, parent.group))
                .select(({ child }) => ({ id: child.id })),
            ),
          }))
          .findOne()
      })
    let live: ReturnType<typeof buildLive> | undefined
    let preload: Promise<void> | undefined
    try {
      live = buildLive()
      const preloadState = { settled: false }
      preload = live.preload().finally(() => {
        preloadState.settled = true
      })
      // Drain startup work with the provider reply still held. The gate and
      // source snapshot establish the request stage without an elapsed-time bound.
      await Promise.race([parentRequested.promise, preload])
      await new Promise<void>((resolve) => setImmediate(resolve))
      const parentPending =
        !parentRequested.isPending() &&
        releaseParent.isPending() &&
        parentSource.size === 0 &&
        !preloadState.settled
      observe(`held`, {
        // Root acquisition timing for an empty window is not promised here.
        parentPending:
          mode === `one group with zero limit` ? null : parentPending,
        requests: childSource.requestedGroups(),
      })
      if (
        parentPending ||
        (mode === `one group with zero limit` && preloadState.settled)
      )
        observe(`reach`, mode)
      releaseParent.resolve()
      await preload
      observe(`ready`, {
        requests: childSource.requestedGroups(),
        rows: live.toArray.map(({ id, kids }) => ({
          id,
          kids: kids.map((row) => row.id),
        })),
      })
    } catch (error) {
      observe(
        `query failure`,
        error instanceof Error ? error.message : String(error),
      )
    } finally {
      releaseParent.resolve()
      await preload?.catch(() => undefined)
      await runCleanups([
        () => live?.cleanup(),
        () => childSource.collection.cleanup(),
        () => parentSource.cleanup(),
      ])
    }
  },
  check({ mode, requiredMode }, trace, expected) {
    const failure = trace.find(
      ({ checkpoint }) => checkpoint === `query failure`,
    )
    if (failure)
      return violation(
        `query failure`,
        `A valid findOne with includes must reach readiness.`,
        findOneDemandLaw,
        { expected: `successful preload`, actual: failure.value },
      )
    for (const checkpoint of [`held`, `ready`] as const) {
      const actual = trace.find(
        (event) => event.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(expected[checkpoint]))
        return violation(
          checkpoint,
          `The child provider received different findOne demand.`,
          findOneDemandLaw,
          { actual, expected: expected[checkpoint] },
        )
    }
    return trace.some(
      ({ checkpoint, value }) =>
        checkpoint === `reach` && value === (requiredMode ?? mode),
    )
      ? pass
      : violation(
          `held`,
          `The parent acquisition must be held at the observation.`,
          findOneDemandLaw,
        )
  },
  calibrations: findOneDemandModes.map((mode) => ({
    name: `${mode}: rejects missing held parent reach`,
    law: findOneDemandLaw,
    history: { constructed: `${mode}/0` },
    corrupt: (trace) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/** A source predicate narrows acquisition as well as the resulting rows.
 * Three provider rows share the requested correlation; only the middle value
 * satisfies equality or both range bounds. A fourth row has that static value
 * under another correlation. Losing a bound or correlation therefore increases
 * served rows even if later graph filtering repairs the final result. Direct,
 * QueryRef and result-union sources share this work judgment. These controlled
 * sources promise the predicate semantics; no transport capability is inferred.
 */
const staticPredicateState = `filtered include loaded`
const staticPredicateShapes = [
  `direct`,
  `direct bounded include`,
  `same alias`,
  `renamed alias`,
  `result union`,
  `populated result union`,
  `projected result union`,
  `result union with an opaque branch`,
  `result union with a bounded branch`,
  `result union with a bounded match`,
] as const
type StaticPredicateHistory = {
  key: number
  shape: (typeof staticPredicateShapes)[number]
  predicate: `equality` | `range conjunction`
}
const staticPredicateReach = ({
  shape,
  predicate,
}: Pick<StaticPredicateHistory, `shape` | `predicate`>) =>
  shape === `direct` && predicate === `equality`
    ? staticPredicateState
    : `${shape}/${predicate}: ${staticPredicateState}`
const staticPredicateCases = staticPredicateShapes.flatMap((shape) =>
  ([`equality`, `range conjunction`] as const).map((predicate) => ({
    shape,
    predicate,
  })),
)
const staticPredicateConstructions = staticPredicateCases.flatMap((scenario) =>
  Array.from({ length: 5 }, (_, index) => ({
    scenario,
    name: `${staticPredicateReach(scenario)}/${index}`,
  })),
)
const requiredStaticPredicate = new WeakMap<StaticPredicateHistory, string>()
const staticPredicateLaw = `A directly loadable include preserves its static source predicate when acquiring its correlation keys.`
oracleProperty({
  id: `includes-work.static-predicate-acquisition`,
  law: {
    statement: staticPredicateLaw,
    authority: `Live-query ARCHITECTURE.md, Demand grouping and ownership, Physical planning and work, and normative work law 12.`,
    limits: `One eager parent and finite cold source rows. Equality and a two-sided numeric range reject neighboring values. Direct, same-alias and renamed QueryRef sources plus result unions preserve the static predicate. The union branches may be empty, export different stored fields, or project a computed field or a bounded relation before outer correlation. A downstream projection may rename the exposed union field. Observes served source keys and public children after preload.`,
  },
  owns: [
    `src/query/compiler/index.ts#compileQueryInternal`,
    `src/query/compiler/joins.ts#processSource`,
    `src/query/compiler/lazy-targets.ts#getLazyLoadTargets`,
    `src/query/ir.ts#followRef`,
  ],
  histories: {
    arbitrary: fc.record({
      key: fc.integer({ min: -20, max: 20 }),
      shape: fc.constantFrom(...staticPredicateShapes),
      predicate: fc.constantFrom(
        `equality` as const,
        `range conjunction` as const,
      ),
    }),
    runs: 20,
    fixedSeeds: [2326],
    states: staticPredicateCases.map(staticPredicateReach),
    constructed: staticPredicateConstructions.map(({ scenario, name }) => ({
      name,
      enters: [staticPredicateReach(scenario)],
      build(sample: StaticPredicateHistory) {
        const history = { ...sample, ...scenario }
        requiredStaticPredicate.set(history, staticPredicateReach(scenario))
        return history
      },
    })),
  },
  resolve: (history) => ({
    ...history,
    requiredState: requiredStaticPredicate.get(history),
  }),
  model: ({ key, shape }) => {
    const peerMatches =
      shape === `populated result union` ||
      shape === `projected result union` ||
      shape === `result union with an opaque branch` ||
      shape === `result union with a bounded match`
    // A window needs its entire static domain. A computed value also needs
    // that domain because a missing stored field can still produce a match.
    const needsPeerDomain =
      shape === `result union with a bounded branch` ||
      shape === `result union with a bounded match` ||
      shape === `result union with an opaque branch`
    return {
      rows: peerMatches ? [`child-${key}`, `peer-${key}`] : [`child-${key}`],
      allowedServed: [
        `child-${key}`,
        ...(peerMatches || needsPeerDomain ? [`peer-${key}`] : []),
        ...(needsPeerDomain ? [`other-peer-${key}`] : []),
      ],
    }
  },
  async driver({ key, shape, predicate }, observe) {
    const parents = createSourceCollection(`static-filter-parent`, [
      { id: `parent`, rank: 0, group: `shared` },
    ])
    const children = createOnDemandChildren(
      [
        ...[key - 1, key, key + 1].map((n) => ({
          id: `child-${n}`,
          group: `shared`,
          peerGroup: `other`,
          n,
        })),
        { id: `other-${key}`, group: `other`, peerGroup: `other`, n: key },
        {
          id: `peer-${key}`,
          group: `other`,
          peerGroup:
            shape === `result union with an opaque branch` ? null : `shared`,
          n: key + 10,
        },
        {
          id: `other-peer-${key}`,
          group: `other`,
          peerGroup: `other`,
          n: key + 10,
        },
      ],
      true,
    )
    const construct = () =>
      createLiveQueryCollection((q) =>
        q.from({ parent: parents }).select(({ parent }) => {
          if (shape === `direct` || shape === `direct bounded include`) {
            const correlated = q
              .from({ child: children.collection })
              .where(({ child }) => eq(child.group, parent.group))
              .where(({ child }) =>
                predicate === `equality`
                  ? eq(child.n, key)
                  : and(gte(child.n, key), lte(child.n, key)),
              )
            // This window belongs to the include itself. The child must
            // acquire its correlation before choosing its first result.
            const childQuery =
              shape === `direct bounded include`
                ? correlated
                    .orderBy(({ child }) => coalesce(child.id, ``), `desc`)
                    .limit(1)
                : correlated
            return {
              id: parent.id,
              children: toArray(
                childQuery.select(({ child }) => ({ id: child.id })),
              ),
            }
          }
          const filtered = q
            .from({ child: children.collection })
            .where(({ child }) =>
              predicate === `equality`
                ? eq(child.n, key)
                : and(gte(child.n, key), lte(child.n, key)),
            )
            .select(({ child }) => ({
              id: child.id,
              group: child.group,
              n: child.n,
            }))
          if (shape === `same alias`)
            return {
              id: parent.id,
              children: toArray(
                q
                  .from({ child: filtered })
                  .where(({ child }) => eq(child.group, parent.group))
                  .select(({ child }) => ({ id: child.id })),
              ),
            }
          if (shape === `renamed alias`)
            return {
              id: parent.id,
              children: toArray(
                q
                  .from({ selected: filtered })
                  .where(({ selected }) => eq(selected.group, parent.group))
                  .select(({ selected }) => ({ id: selected.id })),
              ),
            }
          const peerQuery = q
            .from({ peer: children.collection })
            .where(({ peer }) =>
              eq(peer.n, shape === `result union` ? key - 100 : key + 10),
            )
            .select(({ peer }) => ({
              id: peer.id,
              group:
                shape === `result union with an opaque branch`
                  ? coalesce(peer.peerGroup, `shared`)
                  : peer.peerGroup,
              n: peer.n,
            }))
          // The computed order picks one peer row before outer correlation.
          // Reversing it makes the bounded branch contribute a public child.
          const peerBranch =
            shape === `result union with a bounded branch` ||
            shape === `result union with a bounded match`
              ? peerQuery
                  .orderBy(
                    ({ peer: row }) => coalesce(row.id, ``),
                    shape === `result union with a bounded match`
                      ? `desc`
                      : `asc`,
                  )
                  .limit(1)
              : peerQuery
          const combined = q.unionAll(filtered, peerBranch)
          if (shape === `projected result union`) {
            const projected = combined.select(({ id, group }) => ({
              id,
              division: group,
            }))
            return {
              id: parent.id,
              children: toArray(
                q
                  .from({ selected: projected })
                  .where(({ selected }) => eq(selected.division, parent.group))
                  .select(({ selected }) => ({ id: selected.id })),
              ),
            }
          }
          return {
            id: parent.id,
            children: toArray(
              q
                .from({ selected: combined })
                .where(({ selected }) => eq(selected.group, parent.group))
                .select(({ selected }) => ({ id: selected.id })),
            ),
          }
        }),
      )
    let live: ReturnType<typeof construct> | undefined
    await withOracleCleanup(async () => {
      try {
        live = construct()
        await live.preload()
        observe(`applied`, {
          rows: live.toArray
            .flatMap(({ children: rows }) => rows.map(({ id }) => id))
            .sort(),
          served: children.servedKeys(),
        })
        if (live.size === 1 && children.work() > 0)
          observe(`reach`, staticPredicateReach({ shape, predicate }))
      } catch (error) {
        observe(
          `query failure`,
          error instanceof Error ? error.message : String(error),
        )
      }
    }, [
      () => live?.cleanup(),
      () => children.collection.cleanup(),
      () => parents.cleanup(),
    ])
  },
  check({ shape, predicate, requiredState }, trace, expected) {
    const actual = trace.find(({ checkpoint }) => checkpoint === `applied`)
      ?.value as { rows: Array<string>; served: Array<string> } | undefined
    const failure = trace.find(
      ({ checkpoint }) => checkpoint === `query failure`,
    )
    return !failure &&
      actual !== undefined &&
      JSON.stringify(actual.rows) === JSON.stringify(expected.rows) &&
      actual.served.every((key) => expected.allowedServed.includes(key)) &&
      trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `reach` &&
          value ===
            (requiredState ?? staticPredicateReach({ shape, predicate })),
      )
      ? pass
      : violation(
          `applied`,
          `The include acquired rows outside its static source predicate.`,
          staticPredicateLaw,
          { actual: failure?.value ?? actual, expected },
        )
  },
  calibrations: staticPredicateConstructions.map(({ name }) => ({
    name: `${name}: rejects missing provider reach`,
    law: staticPredicateLaw,
    history: { constructed: name },
    corrupt: (trace) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

// A missing correlation index can still produce complete rows. Its fallback
// diagnostic identifies the child Collection where the caller can add one.
// The suggested selector must read the authored correlation field. Opposite
// decoys distinguish a literal dotted name from traversal of a nested path.
// The real subscription's fallback callback is also a receiving boundary for
// the diagnostic's host mode. Production and processless delivery stay silent;
// they must still admit the same rows. The callback wrapper changes only the
// host while that synchronous diagnostic runs, not provider or graph timing.
const correlationIndexes = [
  'present',
  'absent',
  'automatic',
  'automatic empty field',
  'present empty field',
  'absent empty field',
  'absent dotted field',
  'absent nested field',
  'absent escaped field',
  'null correlation',
  'undefined correlation',
] as const
type CorrelationIndex = (typeof correlationIndexes)[number]
const correlationDiagnosticModes = [
  `development`,
  `production`,
  `without process`,
] as const
type CorrelationDiagnosticHistory = {
  index: CorrelationIndex
  key: number
  environment: (typeof correlationDiagnosticModes)[number]
}
const quietCorrelationDiagnosticModes = [
  `production`,
  `without process`,
] as const
const correlationDiagnosticState = (environment: string) =>
  `${environment} correlation fallback`
type DiagnosticChild = WindowChild & {
  named: { group: string }
  [field: string]: unknown
}
const requiredCorrelationIndex = new WeakMap<
  CorrelationDiagnosticHistory,
  string
>()

oracleProperty({
  id: 'includes-work.correlation-index-diagnostic',
  law: {
    statement:
      'In development a missing correlation index warns once for the fallback plan, identifies its source Collection, and suggests a selector that reads the authored child field. Production or processless diagnostic delivery stays silent and admits the same rows. An explicit or automatically created index serves the plan without that warning. A nullish correlation supplies an empty include without keyed provider work.',
    authority:
      'Live-query ARCHITECTURE.md, Physical planning and work. The existing join fallback diagnostic tells callers where to add the missing index. The 2026-10-08 development-only diagnostic decision and frozen catalog, described by production-error-messages-oracle.test.ts, require host suppression.',
    limits:
      'One ordered parent and one on-demand include with two successive keys. Child paths include ordinary, empty, literal dotted and escaped names and a two-segment nested path. Host mode is controlled at the real subscription fallback callback; this is not a bundled-browser witness.',
  },
  owns: [
    'src/query/compiler/joins.ts#registerLazyDemandPlan',
    'src/query/compiler/index.ts#compileQueryInternal',
    'src/query/live/subset-demand-controller.ts#SubsetDemandController.warnUnoptimized',
    'src/utils/index-advice.ts#formatIndexSelector',
  ],
  histories: {
    arbitrary: fc.record({
      index: fc.constantFrom(...correlationIndexes),
      key: fc.integer({ min: 0, max: 100 }),
      environment: fc.constantFrom(...correlationDiagnosticModes),
    }),
    runs: 8,
    fixedSeeds: [2326],
    states: [
      ...correlationIndexes,
      ...quietCorrelationDiagnosticModes.map(correlationDiagnosticState),
    ],
    constructed: [
      ...correlationIndexes.flatMap((index) =>
        Array.from({ length: 5 }, (_, builder) => ({
          name: `${index}/${builder}`,
          enters: [index],
          build: (sample: CorrelationDiagnosticHistory) => {
            const history: CorrelationDiagnosticHistory = {
              ...sample,
              index,
              environment: `development`,
            }
            requiredCorrelationIndex.set(history, index)
            return history
          },
        })),
      ),
      ...quietCorrelationDiagnosticModes.flatMap((environment) =>
        Array.from({ length: 5 }, (_, builder) => ({
          name: `${correlationDiagnosticState(environment)}/${builder}`,
          enters: [correlationDiagnosticState(environment)],
          build: (sample: CorrelationDiagnosticHistory) => {
            const history: CorrelationDiagnosticHistory = {
              ...sample,
              index: `absent`,
              environment,
            }
            requiredCorrelationIndex.set(
              history,
              correlationDiagnosticState(environment),
            )
            return history
          },
        })),
      ),
    ],
  },
  resolve: (history) => ({
    ...history,
    requiredIndex: requiredCorrelationIndex.get(history),
  }),
  model: ({ index, key, environment }) => {
    const nullish =
      index === 'null correlation' || index === 'undefined correlation'
    const warns = index.startsWith('absent') && environment === `development`
    return {
      rows: nullish ? [] : [`child-${key}`, `child-${key + 1}`],
      warnings: warns ? [true] : [],
      requests: nullish ? [] : [[`group-${key}`], [`group-${key + 1}`]],
      manualSelection: warns
        ? JSON.stringify([`group-${key}`, `group-${key + 1}`])
        : null,
    }
  },
  async driver({ index, key, environment }, observe) {
    const nested = index === 'absent nested field'
    const field = index.endsWith('empty field')
      ? ''
      : nested || index === 'absent dotted field'
        ? 'named.group'
        : index === 'absent escaped field'
          ? `quote"route\\${key}`
          : 'group'
    const parentRows = [key, key + 1].map((rank) => ({
      id: `parent-${rank}`,
      rank,
      group:
        index === 'null correlation'
          ? null
          : index === 'undefined correlation'
            ? undefined
            : `group-${rank}`,
    }))
    const parents = createSourceCollection(
      'correlation diagnostic parents',
      parentRows,
    )
    const childRows = parentRows.map(({ rank }): DiagnosticChild => ({
      id: `child-${rank}`,
      group: `group-${rank}`,
      [field]: nested ? `decoy-${rank}` : `group-${rank}`,
      named: { group: nested ? `group-${rank}` : `decoy-${rank}` },
      n: rank,
    }))
    const children = createOnDemandChildren(
      childRows,
      index.startsWith('automatic'),
    )
    if (index.startsWith('present'))
      children.collection.createIndex((row) => row[field], {
        indexType: BTreeIndex,
      })
    const controlledFallback = new Set<
      CorrelationDiagnosticHistory['environment']
    >()
    const diagnosticMessages: Array<string> = []
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const subscribe = children.collection.subscribeChanges.bind(
      children.collection,
    )
    children.collection.subscribeChanges = (callback, options) => {
      const subscription = subscribe(callback, options)
      const requestSnapshot = subscription.requestSnapshot.bind(subscription)
      subscription.requestSnapshot = (request) => {
        const onUnoptimized = request?.onUnoptimized
        if (!onUnoptimized) return requestSnapshot(request)
        return requestSnapshot({
          ...request,
          onUnoptimized() {
            const nodeProcess = globalThis.process
            const previousMode = nodeProcess.env.NODE_ENV
            const warningsBefore = warn.mock.calls.length
            try {
              if (environment === `without process`)
                Reflect.set(globalThis, `process`, undefined)
              else Reflect.set(nodeProcess.env, `NODE_ENV`, environment)
              const expectedEnvironment =
                environment === `without process`
                  ? typeof process === `undefined`
                  : process.env.NODE_ENV === environment
              if (expectedEnvironment) controlledFallback.add(environment)
              return onUnoptimized()
            } finally {
              Reflect.set(globalThis, `process`, nodeProcess)
              if (previousMode === undefined) delete nodeProcess.env.NODE_ENV
              else nodeProcess.env.NODE_ENV = previousMode
              diagnosticMessages.push(
                ...warn.mock.calls
                  .slice(warningsBefore)
                  .map(([message]) => String(message)),
              )
            }
          },
        })
      }
      return subscription
    }
    const live = createLiveQueryCollection((q) =>
      q
        .from({ parent: parents })
        .orderBy(({ parent }) => parent.rank)
        .limit(1)
        .select(({ parent }) => ({
          id: parent.id,
          children: toArray(
            q
              .from({ child: children.collection })
              .where(({ child }) =>
                eq(nested ? child.named.group : child[field], parent.group),
              )
              .select(({ child }) => ({ id: child.id })),
          ),
        })),
    )
    try {
      await live.preload()
      const rows = live.toArray.flatMap(({ children: items }) =>
        items.map(({ id }) => id),
      )
      await live.utils.setWindow({ offset: 1 })
      rows.push(
        ...live.toArray.flatMap(({ children: items }) =>
          items.map(({ id }) => id),
        ),
      )
      const messages = diagnosticMessages
      const warnings = messages.map(
        (message) =>
          message.includes(`[${children.collection.id}]`) &&
          (message.includes(`"${field}"`) ||
            message.includes(JSON.stringify(field))),
      )
      observe('keys settled', {
        rows,
        warnings,
        requests: children.requestedGroups(),
      })
      observe('manual selector', {
        messages: messages.map((message) =>
          message.replace(`[${children.collection.id}]`, '[child Collection]'),
        ),
        selections: messages.map((message) =>
          selectWithSuggestedIndex(message, childRows),
        ),
      })
      const nullish =
        index === 'null correlation' || index === 'undefined correlation'
      if (children.work() === (nullish ? 0 : 2) && live.size === 1) {
        observe('reach', index)
        if (
          environment !== `development` &&
          controlledFallback.has(environment)
        )
          observe('reach', correlationDiagnosticState(environment))
      }
    } catch (error) {
      observe(
        'synchronous admission failed',
        error instanceof Error ? error.name : String(error),
      )
    } finally {
      warn.mockRestore()
      await live.cleanup()
      await parents.cleanup()
      await children.collection.cleanup()
    }
  },
  check({ index, requiredIndex }, trace, expected) {
    const failure = trace.find(
      ({ checkpoint }) => checkpoint === 'synchronous admission failed',
    )
    if (failure)
      return violation(
        failure.checkpoint,
        'The indexed or fallback include did not admit its valid demand.',
        'correlation index diagnostic',
        { actual: failure.value, expected: 'admitted' },
      )
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === 'keys settled',
    )?.value
    const { manualSelection, ...settled } = expected
    if (!(
      JSON.stringify(actual) === JSON.stringify(settled) &&
      trace.some(
        ({ checkpoint, value }) =>
          checkpoint === 'reach' && value === (requiredIndex ?? index),
      )
    ))
      return violation(
        'keys settled',
        'the correlation fallback did not identify the affected Collection and field',
        'correlation index diagnostic',
        { actual, expected: settled },
      )
    const example = trace.find(
      ({ checkpoint }) => checkpoint === 'manual selector',
    )?.value as { selections: ReadonlyArray<IndexAdviceSelection> } | undefined
    if (
      manualSelection !== null &&
      !example?.selections.some(
        ({ selection }) => selection === manualSelection,
      )
    )
      return violation(
        'manual selector',
        'The suggested index does not select the authored child field.',
        'correlation index diagnostic',
        {
          actual: example,
          expected: manualSelection,
        },
      )
    return pass
  },
  calibrations: [
    ...[
      ...correlationIndexes,
      ...quietCorrelationDiagnosticModes.map(correlationDiagnosticState),
    ].flatMap((state) =>
      Array.from({ length: 5 }, (_, builder) => ({
        name: `${state}/${builder}: rejects missing diagnostic reach`,
        law: `correlation index diagnostic`,
        history: { constructed: `${state}/${builder}` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter(({ checkpoint }) => checkpoint !== `reach`),
      })),
    ),
    ...quietCorrelationDiagnosticModes.map((environment) => ({
      name: `${environment}: rejects a leaked fallback warning`,
      law: `correlation index diagnostic`,
      history: {
        constructed: `${correlationDiagnosticState(environment)}/0`,
      },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((event) =>
          event.checkpoint === `keys settled`
            ? {
                ...event,
                value: {
                  ...(event.value as Record<string, unknown>),
                  warnings: [true],
                },
              }
            : event,
        ),
    })),
    {
      name: `rejects a selector that reads the nested decoy`,
      law: `correlation index diagnostic`,
      history: { constructed: `absent dotted field/0` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `manual selector`
            ? { ...entry, value: { selections: [{ selection: `[]` }] } }
            : entry,
        ),
    },
  ],
})

/**
 * A named join field keeps its meaning even when its first path segment is
 * empty. Eager auto-indexing owes the same applicable equality index as an
 * explicit registration (ARCHITECTURE.md, Identity and Physical planning and
 * work). Once that index exists, adding unrelated installed child rows cannot
 * increase later keyed join work. Correct rows alone cannot establish this.
 *
 * Each history runs the same parent-key changes over a small child source and
 * one with unrelated fillers. Both sources are already populated, so provider
 * settlement cannot hide a local scan. The source-work observer counts rows
 * examined and delivered. A deliberate entries() traversal calibrates its scan
 * count before query construction. Setup and initial index construction are
 * outside the subsequent-change work comparison. The absent-index control owes
 * the same rows and requests but has no indexed-work bound.
 *
 * The independent model filters plain child records by numeric group. The
 * grammar crosses field paths and index modes, randomizes row multiplicity,
 * payloads and filler counts, then moves the parent to another group, a missing
 * group, and back before a random suffix. It rejects no legal runtime action;
 * all parent updates keep one existing key. Public rows, request predicates,
 * advice and index enrollment are compared after preload and applied updates.
 * Provider transport lifetime and elapsed time remain outside this law.
 */
const joinIndexPaths = [
  `ordinary`,
  `empty`,
  `empty first segment`,
  `literal dotted`,
  `escaped`,
] as const
const joinIndexModes = [`automatic`, `explicit`, `absent`] as const
type JoinIndexHistory = {
  path: (typeof joinIndexPaths)[number]
  indexing: (typeof joinIndexModes)[number]
  first: number
  gap: number
  copies: number
  payload: number
  fillers: number
  suffix: Array<number>
}
type JoinIndexChild = {
  id: string
  payload: number
  group: number
  [field: string]: unknown
}
type JoinIndexRows = Array<{
  id: string
  group: number
  childId: string | undefined
  payload: number | undefined
}>
type JoinIndexWork = { examined: number; delivered: number }
type JoinIndexObservation = {
  rows: Array<JoinIndexRows>
  work: Array<JoinIndexWork>
  requests: Array<Array<number>>
  indexes: number
  advice: number
  meter: number
  installed: number
}
const joinIndexState = ({
  path,
  indexing,
}: Pick<JoinIndexHistory, `path` | `indexing`>) => `${path}, ${indexing}`
const joinIndexCases = joinIndexPaths.flatMap((path) =>
  joinIndexModes.map((indexing) => ({ path, indexing })),
)
const requiredJoinIndexState = new WeakMap<JoinIndexHistory, string>()
const joinIndexLaw = `Every named LEFT join path admits an applicable eager automatic index, and unrelated installed rows do not increase later indexed equality-join work.`

oracleProperty({
  id: `includes-work.left-join-index-path`,
  law: {
    statement: joinIndexLaw,
    authority: `Live-query ARCHITECTURE.md, Identity (an empty field name is a field path) and Physical planning and work (applicable indexes avoid unrelated scans); CollectionConfig.autoIndex in src/types.ts, and the join fallback's promise that eager auto-indexing supplies its missing equality index.`,
    limits: `One eager parent and a prepopulated on-demand LEFT-joined child; numeric equality, ordinary/empty/dotted/escaped fields and a nested path with an empty first segment, BTree indexes, one to three child matches per group, and settled parent-key updates. Exact rows and provider keys are checked for automatic, explicit and absent indexes; only the first two owe the work bound. No provider transport or elapsed-time claim.`,
  },
  owns: [
    `src/query/compiler/joins.ts#processJoins`,
    `src/indexes/auto-index.ts#ensureIndexForField`,
  ],
  histories: {
    arbitrary: fc.record({
      path: fc.constantFrom(...joinIndexPaths),
      indexing: fc.constantFrom(...joinIndexModes),
      first: fc.integer({ min: -20, max: 20 }),
      gap: fc.integer({ min: 1, max: 10 }),
      copies: fc.integer({ min: 1, max: 3 }),
      payload: fc.integer({ min: -100, max: 100 }),
      fillers: fc.integer({ min: 8, max: 64 }),
      suffix: fc.array(fc.integer({ min: 0, max: 3 }), {
        minLength: 2,
        maxLength: 5,
      }),
    }),
    runs: 12,
    fixedSeeds: [2326],
    states: joinIndexCases.map(joinIndexState),
    constructed: joinIndexCases.flatMap((scenario) =>
      Array.from({ length: 5 }, (_, index) => ({
        name: `${joinIndexState(scenario)}/${index}`,
        enters: [joinIndexState(scenario)],
        build(sample: JoinIndexHistory) {
          const history = { ...sample, ...scenario, suffix: [...sample.suffix] }
          requiredJoinIndexState.set(history, joinIndexState(scenario))
          return history
        },
      })),
    ),
  },
  resolve(history) {
    const groups = Array.from(
      { length: 4 },
      (_, index) => history.first + index * history.gap,
    )
    const keys = [
      groups[0]!,
      groups[1]!,
      groups[3]!,
      groups[0]!,
      ...history.suffix.map((index) => groups[index]!),
    ]
    const field =
      history.path === `ordinary`
        ? `group`
        : history.path === `empty` || history.path === `empty first segment`
          ? ``
          : history.path === `literal dotted`
            ? `named.group`
            : `quote"route\\${history.payload}`
    const fieldPath =
      history.path === `empty first segment` ? [field, `group`] : [field]
    const child = (
      id: string,
      group: number,
      payload: number,
    ): JoinIndexChild => ({
      id,
      group,
      payload,
      [field]: history.path === `empty first segment` ? { group } : group,
    })
    const children = groups
      .slice(0, 3)
      .flatMap((group, member) =>
        Array.from({ length: history.copies }, (_, copy) =>
          child(
            `child-${member}-${copy}`,
            group,
            history.payload + member * 10 + copy,
          ),
        ),
      )
    const unrelated = Array.from({ length: history.fillers }, (_, index) =>
      child(
        `filler-${index}`,
        history.first + 1000 + index,
        history.payload - index,
      ),
    )
    return {
      ...history,
      requiredState: requiredJoinIndexState.get(history),
      groups,
      keys,
      field,
      fieldPath,
      children,
      unrelated,
    }
  },
  model({ keys, children, indexing }) {
    // Group equality, rather than field spelling or an index implementation,
    // determines the owed LEFT join. An absent match still leaves its parent.
    const rows = keys.map((group): JoinIndexRows => {
      const matching = children.filter((child) => child.group === group)
      return (matching.length > 0 ? matching : [undefined])
        .map((child) => ({
          id: `parent`,
          group,
          childId: child?.id,
          payload: child?.payload,
        }))
        .sort((left, right) =>
          (left.childId ?? ``).localeCompare(right.childId ?? ``),
        )
    })
    const requests = keys
      .filter((key, index) => index === 0 || key !== keys[index - 1])
      .map((key) => [key])
    return {
      rows,
      requests,
      indexes: indexing === `absent` ? 0 : 1,
      advice: indexing === `absent` ? 1 : 0,
    }
  },
  async driver(plan, observe) {
    const {
      keys,
      children: relevant,
      unrelated,
      indexing,
      field,
      fieldPath,
      path,
      groups,
    } = plan
    const run = async (
      filler: Array<JoinIndexChild>,
    ): Promise<JoinIndexObservation> => {
      const childRows = [...relevant, ...filler]
      const requests: Array<Array<number>> = []
      const children = createCollection<JoinIndexChild, string>({
        id: `left-join-index-${filler.length}`,
        getKey: (row) => row.id,
        autoIndex: indexing === `automatic` ? `eager` : `off`,
        defaultIndexType: BTreeIndex,
        syncMode: `on-demand`,
        sync: {
          sync({ begin, write, commit, markReady }) {
            begin()
            for (const row of childRows)
              write({ type: `insert`, value: { ...row } })
            commit()
            markReady()
            return {
              loadSubset({ where }) {
                // Include the missing group's sentinel when interpreting the
                // provider predicate: an empty response still owes a request.
                requests.push(
                  groups.filter((group) => {
                    const sentinel = {
                      [field]:
                        path === `empty first segment` ? { group } : group,
                    }
                    return (
                      where === undefined ||
                      evaluateReferenceExpression(where, sentinel) === true
                    )
                  }),
                )
                return true
              },
            }
          },
        },
      })
      const parents = createSourceCollection(`left-join-index-parent`, [
        { id: `parent`, group: keys[0]! },
      ])
      const warnings = vi.spyOn(console, `warn`).mockImplementation(() => {})
      let live:
        | {
            preload: () => Promise<void>
            cleanup: () => Promise<void>
            readonly toArray: ReadonlyArray<JoinIndexRows[number]>
          }
        | undefined
      return withOracleCleanup(async () => {
        await children.preload()
        const sourceWork = countSourceWork(children)
        const beforeMeter = sourceWork()
        for (const entry of children.entries()) void entry
        const meter = sourceWork().examined - beforeMeter.examined
        if (indexing === `explicit`)
          children.createIndex((row) =>
            path === `empty first segment`
              ? (row[field] as unknown as { group: number }).group
              : row[field],
          )
        live = createLiveQueryCollection((q) =>
          q
            .from({ parent: parents })
            .leftJoin({ child: children }, ({ parent, child }) =>
              eq(
                parent.group,
                path === `empty first segment`
                  ? (child[field] as unknown as { group: number }).group
                  : child[field],
              ),
            )
            .select(({ parent, child }) => ({
              id: parent.id,
              group: parent.group,
              childId: child.id,
              payload: child.payload,
            })),
        )
        await live.preload()
        const read = (): JoinIndexRows =>
          live!.toArray
            .map((value) => {
              return {
                id: value.id,
                group: value.group,
                childId: value.childId,
                payload: value.payload,
              }
            })
            .sort((left, right) =>
              (left.childId ?? ``).localeCompare(right.childId ?? ``),
            )
        const rows = [read()]
        const work: Array<JoinIndexWork> = []
        for (const group of keys.slice(1)) {
          const before = sourceWork()
          const mutation = parents.update(`parent`, (draft) => {
            draft.group = group
          })
          await mutation.when(`settled`)
          rows.push(read())
          const after = sourceWork()
          work.push({
            examined: after.examined - before.examined,
            delivered: after.delivered - before.delivered,
          })
        }
        return {
          rows,
          work,
          requests,
          indexes: children
            .getIndexMetadata()
            .filter(
              ({ expression }) =>
                expression.type === `ref` &&
                expression.path.length === fieldPath.length &&
                expression.path.every(
                  (part, index) => part === fieldPath[index],
                ),
            ).length,
          advice: warnings.mock.calls.filter(
            ([message]) =>
              String(message).includes(`[${children.id}]`) &&
              String(message).includes(`Join requires an index`),
          ).length,
          meter,
          installed: childRows.length,
        }
      }, [
        () => live?.cleanup(),
        () => parents.cleanup(),
        () => children.cleanup(),
        () => warnings.mockRestore(),
      ])
    }
    try {
      const baseline = await run([])
      observe(`baseline`, baseline)
      const scaled = await run(unrelated)
      observe(`scaled`, scaled)
      if (
        keys.length >= 6 &&
        unrelated.length > 0 &&
        baseline.rows.length === keys.length &&
        scaled.rows.length === keys.length
      )
        observe(`reach`, joinIndexState(plan))
    } catch (error) {
      observe(`query failure`, describeOracleCleanupError(error))
    }
  },
  check(plan, trace, expected) {
    const failure = trace.find(
      ({ checkpoint }) => checkpoint === `query failure`,
    )
    if (failure)
      return violation(
        failure.checkpoint,
        `A legal indexed join failed.`,
        joinIndexLaw,
        { actual: failure.value, expected: `settled rows` },
      )
    const observations = [`baseline`, `scaled`].map(
      (checkpoint) =>
        trace.find((entry) => entry.checkpoint === checkpoint)?.value as
          JoinIndexObservation | undefined,
    )
    for (const [index, actual] of observations.entries()) {
      const checkpoint = index === 0 ? `baseline` : `scaled`
      if (
        !actual ||
        JSON.stringify(actual.rows) !== JSON.stringify(expected.rows) ||
        JSON.stringify(actual.requests) !== JSON.stringify(expected.requests) ||
        actual.meter !== actual.installed
      )
        return violation(
          checkpoint,
          `Rows, provider demand or the local-work observer disagreed with the plain join model.`,
          joinIndexLaw,
          { actual, expected },
        )
    }
    const [baseline, scaled] = observations as [
      JoinIndexObservation,
      JoinIndexObservation,
    ]
    if (
      plan.indexing !== `absent` &&
      JSON.stringify(scaled.work) !== JSON.stringify(baseline.work)
    )
      return violation(
        `indexed source work`,
        `Unrelated installed child rows increased settled keyed-join work.`,
        joinIndexLaw,
        { actual: scaled.work, expected: baseline.work },
      )
    for (const actual of [baseline, scaled])
      if (
        actual.indexes !== expected.indexes ||
        actual.advice !== expected.advice
      )
        return violation(
          `index enrollment and advice`,
          `The named join field did not receive its applicable index.`,
          joinIndexLaw,
          {
            actual: { indexes: actual.indexes, advice: actual.advice },
            expected: { indexes: expected.indexes, advice: expected.advice },
          },
        )
    return trace.some(
      ({ checkpoint, value }) =>
        checkpoint === `reach` &&
        value === (plan.requiredState ?? joinIndexState(plan)),
    )
      ? pass
      : violation(
          `reach`,
          `The history omitted its field-path/index-mode receiving state.`,
          joinIndexLaw,
        )
  },
  calibrations: [
    ...joinIndexCases.map((scenario) => ({
      name: `${joinIndexState(scenario)} rejects missing generated state`,
      law: joinIndexLaw,
      history: { constructed: `${joinIndexState(scenario)}/0` },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
    {
      name: `rejects filler-dependent indexed scan work`,
      law: joinIndexLaw,
      history: { constructed: `ordinary, explicit/0` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `scaled`
            ? {
                ...entry,
                value: {
                  ...(entry.value as JoinIndexObservation),
                  work: (entry.value as JoinIndexObservation).work.map(
                    (work) => ({ ...work, examined: work.examined + 1 }),
                  ),
                },
              }
            : entry,
        ),
    },
    {
      name: `rejects a lost unmatched parent`,
      law: joinIndexLaw,
      history: { constructed: `ordinary, explicit/0` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `scaled`
            ? {
                ...entry,
                value: {
                  ...(entry.value as JoinIndexObservation),
                  rows: (entry.value as JoinIndexObservation).rows.map(
                    (rows, index) => (index === 2 ? [] : rows),
                  ),
                },
              }
            : entry,
        ),
    },
  ],
})

/**
 * Runs one case and returns how many forward window moves its work bound
 * checked strictly, the reach a generated campaign must show.
 */
async function checkWindowedIncludeWork(testCase: WindowCase): Promise<number> {
  let strictForwardMoves = 0
  const parents = new Map<string, WindowParent>()
  const children = new Map<string, WindowChild>()
  const grandchildren = new Map<string, WindowGrandchild>()
  let nextRank = 0
  let nextChild = 0
  let nextGroup = testCase.groups
  const addChildren = (group: string, count: number) => {
    const added: Array<WindowChild> = []
    for (let index = 0; index < count; index++) {
      const child = { id: `child-${nextChild}`, group, n: nextChild++ }
      children.set(child.id, child)
      added.push(child)
      const grandchild = { id: `grand-${child.id}`, childId: child.id }
      grandchildren.set(grandchild.id, grandchild)
    }
    return added
  }
  for (let group = 0; group < testCase.groups; group++) {
    addChildren(`group-${group}`, testCase.childrenPerGroup)
  }
  for (let index = 0; index < testCase.parents; index++) {
    const parent = {
      id: `parent-${index}`,
      rank: (nextRank += 2),
      group: `group-${index % testCase.groups}`,
    }
    parents.set(parent.id, parent)
  }
  for (const [index, copy] of testCase.copies.entries()) {
    const source = [...parents.values()][copy.pick % parents.size]!
    const group = copy.group ? source.group : `group-${nextGroup++}`
    if (!copy.group) addChildren(group, testCase.childrenPerGroup)
    const parent = { id: `parent-copy-${index}`, rank: source.rank, group }
    parents.set(parent.id, parent)
  }
  const initialChildIds = [...children.keys()]
  const keptChildren = testCase.childFilter
    ? new Set(
        testCase.childFilter.map(
          (index) => initialChildIds[index % initialChildIds.length]!,
        ),
      )
    : undefined
  const filterGroups =
    testCase.parentFilter &&
    testCase.parentFilter.map((index) => `group-${index % testCase.groups}`)
  const keptParents = () =>
    [...parents.values()].filter(
      (parent) => !filterGroups || filterGroups.includes(parent.group),
    )

  const parentSource = createSourceCollection(`window-parents`, [
    ...parents.values(),
  ])
  const onDemand =
    testCase.childSource === `on-demand`
      ? createOnDemandChildren([...children.values()])
      : undefined
  const childSource = (onDemand?.collection ??
    createSourceCollection(`window-children`, [
      ...children.values(),
    ])) as unknown as Collection<WindowChild>
  const grandchildSource = createSourceCollection(`window-grandchildren`, [
    ...grandchildren.values(),
  ])
  let cleanupLive: (() => Promise<void>) | undefined
  let primary: { error: unknown } | undefined
  try {
    await Promise.all(
      [parentSource, grandchildSource, ...(onDemand ? [] : [childSource])].map(
        (source) => source.preload(),
      ),
    )
    parentSource.createIndex((row) => row.rank, { indexType: BTreeIndex })
    childSource.createIndex((row) => row.group, { indexType: BTreeIndex })
    grandchildSource.createIndex((row) => row.childId, {
      indexType: BTreeIndex,
    })
    const localChildWork = onDemand ? undefined : countSourceWork(childSource)
    const childWork = () => onDemand?.work() ?? localChildWork!().delivered
    const grandWork = countSourceWork(grandchildSource)
    // Change batches the parent Collection delivers to the query. More than
    // the step's own parent write (or, at preload, the initial load) means
    // the ordered loader acquired more rows: a refill or a tie load.
    let parentBatches = 0
    const subscribeParents = parentSource.subscribeChanges.bind(parentSource)
    parentSource.subscribeChanges = (callback, options) =>
      subscribeParents((changes) => {
        if (changes.length > 0) parentBatches++
        callback(changes)
      }, options)
    // A checkpoint's work bound, or none where the generated campaign
    // cannot bound a transient top-K row; a replay allows its overshoot.
    const workBound = (bound: number, loads: number) =>
      loads === 0
        ? bound
        : testCase.overshoot === undefined
          ? Number.POSITIVE_INFINITY
          : bound + testCase.overshoot
    const changeChild = async (type: `insert` | `delete`, row: WindowChild) => {
      if (onDemand) {
        onDemand.change(type, row)
        return
      }
      await (
        type === `insert` ? childSource.insert(row) : childSource.delete(row.id)
      ).when(`settled`)
    }

    const live = createLiveQueryCollection((q) => {
      const grandOf = (childId: unknown) =>
        materialize(
          q
            .from({ grandchild: grandchildSource })
            .where(({ grandchild }) => eq(grandchild.childId, childId))
            .select(({ grandchild }) => ({ id: grandchild.id })),
        )
      const kidsOf = (group: unknown) => {
        const inGroup = q
          .from({ child: childSource })
          .where(({ child }) => eq(child.group, group))
        const groupChildren = keptChildren
          ? inGroup.where(({ child }) =>
              keptChildren.size === 1
                ? eq(child.id, [...keptChildren][0])
                : inArray(child.id, [...keptChildren]),
            )
          : inGroup
        const byN = groupChildren.orderBy(({ child }) => child.n, `desc`)
        switch (testCase.childForm) {
          case `materialize`:
            return materialize(
              groupChildren.select(({ child }) => ({ id: child.id })),
            )
          case `collection`:
            return include(
              groupChildren.select(({ child }) => ({ id: child.id })),
            )
          case `nested`:
            return materialize(
              groupChildren.select(({ child }) => ({
                id: child.id,
                grand: grandOf(child.id),
              })),
            )
          case `limited-nested`:
            return toArray(
              byN.limit(2).select(({ child }) => ({
                id: child.id,
                grand: grandOf(child.id),
              })),
            )
          case `findOne`:
            return materialize(
              byN.select(({ child }) => ({ id: child.id })).findOne(),
            )
          case `limited`:
            return toArray(
              byN.limit(2).select(({ child }) => ({ id: child.id })),
            )
          case `ordered`:
            return toArray(byN.select(({ child }) => ({ id: child.id })))
        }
      }
      const parentRows = q.from({ parent: parentSource })
      const filtered = !filterGroups
        ? parentRows
        : parentRows.where(({ parent }) =>
            filterGroups.length === 1
              ? eq(parent.group, filterGroups[0])
              : inArray(parent.group, filterGroups),
          )
      const ordered = filtered.orderBy(
        ({ parent }) => parent.rank,
        testCase.direction,
      )
      const windowed =
        testCase.parentForm === `orderOnly`
          ? ordered
          : testCase.parentForm === `findOne`
            ? testCase.findOneOffset === false
              ? ordered
              : ordered.offset(testCase.offset)
            : ordered.offset(testCase.offset).limit(testCase.limit)
      const selected = testCase.distinct
        ? windowed
            .select(({ parent }) => ({
              rank: parent.rank,
              group: parent.group,
              kids: kidsOf(parent.group),
            }))
            .distinct()
        : windowed.select(({ parent }) => ({
            id: parent.id,
            rank: parent.rank,
            group: parent.group,
            kids: kidsOf(parent.group),
          }))
      return testCase.parentForm === `findOne`
        ? (selected.findOne() as unknown as typeof selected)
        : selected
    })
    cleanupLive = () => live.cleanup()

    let shown =
      testCase.parentForm === `orderOnly`
        ? { offset: 0, limit: Number.POSITIVE_INFINITY }
        : testCase.parentForm === `findOne`
          ? {
              offset: testCase.findOneOffset === false ? 0 : testCase.offset,
              limit: 1,
            }
          : { offset: testCase.offset, limit: testCase.limit }
    // A findOne's window keeps its compiled limit, 1, and setWindow may move
    // only its offset. A window requested before the live query starts
    // replaces the compiled one before its first load.
    const windowFor = (window: { offset: number; limit: number }) =>
      testCase.parentForm === `findOne` ? { offset: window.offset } : window
    const startWindow = testCase.startWindow
    const startSettled = startWindow
      ? live.utils.setWindow(windowFor(startWindow))
      : true
    if (startWindow) shown = { ...shown, ...windowFor(startWindow) }
    const sign = testCase.direction === `asc` ? 1 : -1
    const sortedUnits = () =>
      windowUnits(keptParents(), testCase.distinct).sort(
        (left, right) => sign * (left.rank - right.rank),
      )
    const shownRows = (): Array<ShownRow> =>
      (
        live.toArray as unknown as Array<{
          id?: string
          rank: number
          group: string
          kids: unknown
        }>
      ).map((row) => ({
        key: testCase.distinct ? `${row.rank}|${row.group}` : row.id!,
        rank: row.rank,
        group: row.group,
        kids: observeKids(row.kids, testCase.childForm),
      }))
    const expectWindow = (label: string): Array<ShownRow> => {
      const units = sortedUnits()
      const actual = shownRows()
      oracleAssertion('includes work-counter-oracle comparison 854', () =>
        expect(
          actual.map((row) => row.rank),
          `${label}: ranks`,
        ).toEqual(
          units
            .slice(shown.offset, shown.offset + shown.limit)
            .map((unit) => unit.rank),
        ),
      )
      const byKey = new Map(units.map((unit) => [unit.key, unit]))
      for (const row of actual) {
        const unit = byKey.get(row.key)
        oracleAssertion('includes work-counter-oracle comparison 865', () =>
          expect(unit, `${label}: ${row.key} is a unit`).toBeDefined(),
        )
        oracleAssertion('includes work-counter-oracle comparison 866', () =>
          expect([row.rank, row.group], `${label}: ${row.key}`).toEqual([
            unit!.rank,
            unit!.group,
          ]),
        )
        oracleAssertion('includes work-counter-oracle comparison 870', () =>
          expect(row.kids, `${label}: ${row.key} include`).toEqual(
            modelKids(
              row.group,
              testCase.childForm,
              children,
              grandchildren,
              keptChildren,
            ),
          ),
        )
      }
      oracleAssertion('includes work-counter-oracle comparison 880', () =>
        expect(
          new Set(actual.map((row) => row.key)).size,
          `${label}: distinct rows`,
        ).toBe(actual.length),
      )
      return actual
    }
    const childrenOf = (rows: Iterable<ShownRow>) => {
      const groups = new Set([...rows].map((row) => row.group))
      return [...children.values()].filter((child) => groups.has(child.group))
        .length
    }
    // Children whose grandchildren an include shows, by id.
    const shownKids = (rows: Iterable<ShownRow>) =>
      new Set(
        [...rows].flatMap((row) =>
          testCase.childForm === `nested` ||
          testCase.childForm === `limited-nested`
            ? (row.kids as Array<{ id: string }>).map((kid) => kid.id)
            : [],
        ),
      )
    const grandchildrenOf = (kids: ReadonlySet<string>) =>
      [...grandchildren.values()].filter((grandchild) =>
        kids.has(grandchild.childId),
      ).length

    await live.preload()
    if (startSettled !== true) await startSettled
    await new Promise((resolve) => setTimeout(resolve, 0))
    let before = expectWindow(`rows after preload`)
    oracleAssertion('includes work-counter-oracle comparison 910', () =>
      expect(live.utils.getWindow(), `window after preload`).toEqual(shown),
    )
    const preloadLoads = Math.max(0, parentBatches - 1)
    oracleAssertion('includes work-counter-oracle comparison 912', () =>
      expect(childWork(), `child rows loaded by preload`).toBeLessThanOrEqual(
        workBound(childrenOf(before), preloadLoads),
      ),
    )
    oracleAssertion('includes work-counter-oracle comparison 915', () =>
      expect(
        grandWork().delivered,
        `grandchild rows loaded by preload`,
      ).toBeLessThanOrEqual(
        workBound(grandchildrenOf(shownKids(before)), preloadLoads),
      ),
    )

    let windowBefore: { offset: number; limit: number } | undefined
    for (const [step, command] of testCase.history.entries()) {
      windowBefore = undefined
      const childBefore = childWork()
      const grandBefore = grandWork().delivered
      const batchesBefore = parentBatches
      const ids = [...parents.keys()]
      const childIds = [...children.keys()]
      if (command.type === `insert-parent`) {
        const source =
          command.copy === null || ids.length === 0
            ? undefined
            : parents.get(ids[command.copy % ids.length]!)!
        const group = source?.group ?? `group-${nextGroup++}`
        if (!source) {
          const added = addChildren(group, testCase.childrenPerGroup)
          for (const child of added) await changeChild(`insert`, child)
          await grandchildSource
            .insert(
              added.map((child) => grandchildren.get(`grand-${child.id}`)!),
            )
            .when(`settled`)
        }
        const parent = {
          id: `parent-new-${step}`,
          rank: source?.rank ?? (nextRank += 2) - 1,
          group,
        }
        parents.set(parent.id, parent)
        await parentSource.insert(parent).when(`settled`)
      } else if (command.type === `delete-parent`) {
        if (ids.length === 0) continue
        const id = ids[command.pick % ids.length]!
        parents.delete(id)
        await parentSource.delete(id).when(`settled`)
      } else if (command.type === `rank`) {
        if (ids.length === 0) continue
        const id = ids[command.pick % ids.length]!
        // Move the parent past every other rank, so it crosses the window.
        const ranks = [...parents.values()].map((parent) => parent.rank)
        const rank = command.up
          ? Math.max(...ranks) + 1
          : Math.min(...ranks) - 1
        parents.set(id, { ...parents.get(id)!, rank })
        await parentSource
          .update(id, (draft) => {
            draft.rank = rank
          })
          .when(`settled`)
      } else if (command.type === `insert-child`) {
        const groups = [...new Set([...parents.values()].map((p) => p.group))]
        if (groups.length === 0) continue
        const child = {
          id: `child-${nextChild}`,
          group: groups[command.pick % groups.length]!,
          n: nextChild++,
        }
        children.set(child.id, child)
        await changeChild(`insert`, child)
      } else if (command.type === `delete-child`) {
        if (childIds.length === 0) continue
        const child = children.get(childIds[command.pick % childIds.length]!)!
        children.delete(child.id)
        await changeChild(`delete`, child)
      } else {
        windowBefore = shown
        const requested = windowFor({
          offset: command.offset,
          limit: command.limit,
        })
        shown = { ...shown, ...requested }
        const settled = live.utils.setWindow(requested)
        if (settled !== true) await settled
      }
      await new Promise((resolve) => setTimeout(resolve, 0))
      const after = expectWindow(`rows after step ${step}`)
      oracleAssertion('includes work-counter-oracle comparison 998', () =>
        expect(live.utils.getWindow(), `window after step ${step}`).toEqual(
          shown,
        ),
      )
      const beforeKeys = new Set(before.map((row) => row.key))
      const shownGroups = new Set(before.map((row) => row.group))
      // A step may newly load only the groups of rows that entered the
      // window and were not shown before it.
      const loadable = new Set(
        after
          .filter((row) => !beforeKeys.has(row.key))
          .map((row) => row.group)
          .filter((group) => !shownGroups.has(group)),
      )
      const kidsBefore = shownKids(before)
      const kidsEntered = new Set(
        [...shownKids(after)].filter((kid) => !kidsBefore.has(kid)),
      )
      const parentWrite =
        command.type === `insert-parent` ||
        command.type === `delete-parent` ||
        command.type === `rank`
          ? 1
          : 0
      const stepLoads = Math.max(0, parentBatches - batchesBefore - parentWrite)
      if (
        command.type === `move` &&
        command.offset > (windowBefore?.offset ?? 0) &&
        (stepLoads === 0 || testCase.overshoot === 0)
      ) {
        strictForwardMoves++
      }
      // Child rows the step writes reach a local subscription whether or not
      // their group is loaded, so each counts once: a fresh parent's group,
      // or one inserted or deleted child.
      // The grandchild source is always local; a fresh group writes one
      // grandchild per child.
      const freshGroup =
        command.type === `insert-parent` && command.copy === null
          ? testCase.childrenPerGroup
          : 0
      const written = onDemand
        ? 0
        : command.type === `insert-child` || command.type === `delete-child`
          ? 1
          : freshGroup
      oracleAssertion('includes work-counter-oracle comparison 1041', () =>
        expect(
          childWork() - childBefore,
          `child rows loaded by step ${step}`,
        ).toBeLessThanOrEqual(
          workBound(
            [...children.values()].filter((child) => loadable.has(child.group))
              .length + written,
            stepLoads,
          ),
        ),
      )
      oracleAssertion('includes work-counter-oracle comparison 1051', () =>
        expect(
          grandWork().delivered - grandBefore,
          `grandchild rows loaded by step ${step}`,
        ).toBeLessThanOrEqual(
          workBound(grandchildrenOf(kidsEntered) + freshGroup, stepLoads),
        ),
      )
      before = after
    }
    return strictForwardMoves
  } catch (error) {
    primary = { error }
    throw error
  } finally {
    await runCleanups(
      [
        async () => cleanupLive?.(),
        async () => parentSource.cleanup(),
        async () => childSource.cleanup(),
        async () => grandchildSource.cleanup(),
      ],
      primary,
    )
  }
}

// The parts this file declares. The windowed check runs each history through
// the window model and compares the shown rows with it. The three metamorphic
// checks compare each scaled fixture with its minimal baseline run. The grammar
// is the windowed history generator, which the reconstruction test samples.
/** A fixed history: its strict forward-move tally is not reach evidence. */
async function expectWindowedIncludeWork(testCase: WindowCase): Promise<void> {
  await checkWindowedIncludeWork(testCase)
}

const fixedWindowCase: WindowCase = {
  parents: 8,
  groups: 8,
  copies: [],
  childrenPerGroup: 2,
  childForm: `materialize`,
  childSource: `local`,
  parentForm: `page`,
  parentFilter: null,
  direction: `asc`,
  distinct: false,
  offset: 0,
  limit: 2,
  history: [],
}

// The fixed parent-window histories, each replayed through the shared window
// check. Their strict forward-move tally is not reach evidence.
type WindowFixedHistory = { name: string; testCase: WindowCase }
const windowFixedHistories: Array<WindowFixedHistory> = [
  ...[false, true].map((distinct): WindowFixedHistory => ({
    name: `loads children only for a late page's parents (distinct=${distinct})`,
    testCase: {
      ...fixedWindowCase,
      parents: 40,
      groups: 40,
      childrenPerGroup: 3,
      direction: `desc`,
      distinct,
      offset: 20,
      history: [{ type: `move`, offset: 10, limit: 3 }],
    },
  })),
  ...([`ordered`, `limited`, `limited-nested`] as const).map(
    (childForm): WindowFixedHistory => ({
      name: `moves the parent window, not the ${childForm} child's`,
      testCase: {
        ...fixedWindowCase,
        childForm,
        history: [{ type: `move`, offset: 3, limit: 2 }],
      },
    }),
  ),
  {
    name: `collapses parents whose selected values match under distinct`,
    testCase: {
      ...fixedWindowCase,
      copies: [
        { pick: 1, group: true },
        { pick: 2, group: false },
      ],
      distinct: true,
      limit: 3,
      history: [{ type: `insert-parent`, copy: 3 }],
    },
  },
  {
    name: `creates no static child demand from a static parent filter`,
    testCase: {
      ...fixedWindowCase,
      childSource: `on-demand`,
      parentFilter: [0, 1, 2, 3, 4],
      offset: 3,
      limit: 1,
    },
  },
  // On demand, a group's children arrive only through a load, so a fresh
  // parent past the narrowed window must not load them.
  {
    name: `stops routing rows that setWindow drops from an orderBy-only parent`,
    testCase: {
      ...fixedWindowCase,
      childrenPerGroup: 3,
      childSource: `on-demand`,
      parentForm: `orderOnly`,
      history: [
        { type: `move`, offset: 0, limit: 2 },
        { type: `insert-parent`, copy: null },
      ],
    },
  },
  {
    name: `loads one page of children for a findOne parent`,
    testCase: {
      ...fixedWindowCase,
      childForm: `findOne`,
      parentForm: `findOne`,
      offset: 5,
    },
  },
  // A window requested before start can drop rows a static filter names,
  // so static child demand must not load their children.
  {
    name: `creates no static child demand under a window requested before start`,
    testCase: {
      ...fixedWindowCase,
      childForm: `ordered`,
      childSource: `on-demand`,
      parentForm: `orderOnly`,
      parentFilter: [0, 1, 2, 3, 4, 5],
      startWindow: { offset: 0, limit: 1 },
    },
  },
  // A child's static filter names a child whose parent the window drops, so
  // its grandchild demand must wait for the window too.
  {
    name: `creates no static grandchild demand below a windowed parent`,
    testCase: {
      ...fixedWindowCase,
      parents: 10,
      groups: 10,
      childrenPerGroup: 1,
      childForm: `nested`,
      limit: 1,
      childFilter: [5],
    },
  },
  // A window requested before start that moves a findOne past its one named
  // correlation value drops that row, so its children must not load; one at
  // offset 0 drops nothing, so its static demand still starts at once.
  {
    name: `creates no static child demand for a findOne moved past its named value before start`,
    testCase: {
      ...fixedWindowCase,
      parents: 21,
      groups: 11,
      childrenPerGroup: 1,
      parentForm: `findOne`,
      findOneOffset: false,
      parentFilter: [10],
      startWindow: { offset: 1, limit: 1 },
    },
  },
  // Forward moves load more parent rows, so the generated campaigns cannot
  // check them strictly; these do, with no overshoot allowed.
  ...(
    [
      [`local`, false],
      [`local`, true],
      [`on-demand`, false],
      [`on-demand`, true],
    ] as const
  ).map(([childSource, distinct]): WindowFixedHistory => ({
    name: `moves the window forward strictly (${childSource} children, distinct=${distinct})`,
    testCase: {
      ...fixedWindowCase,
      parents: 40,
      groups: 40,
      childrenPerGroup: 2,
      childSource,
      distinct,
      history: [
        { type: `move`, offset: 20, limit: 2 },
        { type: `move`, offset: 30, limit: 2 },
      ],
      overshoot: 0,
    },
  })),
]

const orderedWindowLaw = `A parent window bounds child loading: only the rows the window shows activate routes and create child demand.`

describe(`includes work under an ordered parent window`, () => {
  // Replays of transient top-K rows (#2151). Each shows the correct
  // rows and loads one child row beyond the bound, at a checkpoint where the
  // parent's ordered acquisition had not completed: a held row moved past every
  // other rank, a tie loaded at the window edge during preload, and a window
  // move while the loader refills. A larger overshoot fails.
  const transient: Array<[string, WindowCase]> = [
    [
      `a desc held row moved to the lowest rank`,
      {
        ...fixedWindowCase,
        parents: 24,
        groups: 12,
        childrenPerGroup: 1,
        direction: `desc`,
        offset: 1,
        limit: 1,
        history: [{ type: `rank`, pick: 1_257_390_839, up: false }],
      },
    ],
    [
      `an asc held row moved to the highest rank`,
      {
        ...fixedWindowCase,
        parents: 36,
        groups: 18,
        childrenPerGroup: 1,
        offset: 1,
        limit: 1,
        history: [{ type: `rank`, pick: 0, up: true }],
      },
    ],
    [
      `a tie at the window edge during preload (late page)`,
      {
        ...fixedWindowCase,
        parents: 38,
        groups: 19,
        copies: [{ pick: 735_689_178, group: false }],
        childrenPerGroup: 1,
        direction: `desc`,
        offset: 17,
        limit: 1,
      },
    ],
    [
      `ties at the window edge during preload (two rows)`,
      {
        ...fixedWindowCase,
        parents: 33,
        groups: 17,
        copies: [
          { pick: 0, group: false },
          { pick: 0, group: false },
          { pick: 0, group: false },
          { pick: 1_163_054_548, group: false },
        ],
        childrenPerGroup: 1,
        direction: `desc`,
        offset: 3,
        limit: 2,
      },
    ],
    [
      `ties at the window edge during preload (first row)`,
      {
        ...fixedWindowCase,
        parents: 11,
        groups: 6,
        copies: [
          { pick: 0, group: false },
          { pick: 0, group: false },
          { pick: 1_080_707_742, group: false },
        ],
        childrenPerGroup: 1,
        direction: `desc`,
        offset: 0,
        limit: 1,
      },
    ],
    [
      `a window move while the loader refills`,
      {
        ...fixedWindowCase,
        parents: 33,
        groups: 17,
        childrenPerGroup: 1,
        offset: 1,
        limit: 2,
        history: [
          { type: `rank`, pick: 29_374_524, up: false },
          { type: `insert-parent`, copy: 5 },
          { type: `move`, offset: 4, limit: 1 },
        ],
      },
    ],
  ]

  oracleProperty({
    id: `includes-work.ordered-window-fixed`,
    law: {
      statement: orderedWindowLaw,
      authority: `Law 12 (work) and the physical planning and work contract in packages/db/src/query/live/ARCHITECTURE.md, stated at the start of this owner.`,
      limits: `The named fixed parent-window histories, including strict forward moves that the generated campaign cannot check strictly.`,
    },
    owns: [
      `src/collection/index.ts#createCollection`,
      `src/indexes/btree-index.ts`,
      `src/local-only.ts#localOnlyCollectionOptions`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
    ],
    histories: windowFixedHistories,
    label: ({ name }) => name,
    resolve: (history) => ({ ...history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(orderedWindowLaw, plan, observe, () =>
        expectWindowedIncludeWork(plan.testCase),
      ),
    check: forwardAssertionJudgment,
  })

  oracleProperty({
    id: `includes-work.transient-top-k`,
    law: {
      statement: orderedWindowLaw,
      authority: `Law 12 (work) and the physical planning and work contract in packages/db/src/query/live/ARCHITECTURE.md, stated at the start of this owner.`,
      limits: `The six replays of transient top-K rows (a recorded limit, #2151), each allowed one extra loaded child row, and their zero-overshoot calibrations.`,
    },
    owns: [
      `src/collection/index.ts#createCollection`,
      `src/indexes/btree-index.ts`,
      `src/local-only.ts#localOnlyCollectionOptions`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
    ],
    histories: transient.map(([name, testCase]) => ({ name, testCase })),
    label: ({ name }) => `bounds a transient top-K row: ${name}`,
    resolve: (history) => ({ ...history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(orderedWindowLaw, plan, observe, () =>
        expectWindowedIncludeWork({ ...plan.testCase, overshoot: 1 }),
      ),
    check: forwardAssertionJudgment,
    calibrations: transient.map(([name]) => ({
      name: `reaches a transient top-K row: ${name}`,
      law: orderedWindowLaw,
      // The former calibration body: the same replay fails when no overshoot is
      // allowed, so it reaches a transient row and the loader-activity
      // observation sees it. It applies to its own replay only; on another
      // replay it reports no rejection, so the framework tries the next one.
      // Exactly the old matcher: only a rejection whose message names the
      // loaded child rows counts; any other failure is rethrown without the
      // shared check's marking and fails this calibration.
      driver: (
        plan: WindowFixedHistory,
        observe: (checkpoint: string, value: unknown) => void,
      ) =>
        recordAssertionJudgment(orderedWindowLaw, plan, observe, async () => {
          if (plan.name !== name) return
          try {
            await checkWindowedIncludeWork({ ...plan.testCase, overshoot: 0 })
          } catch (error) {
            if (
              error instanceof Error &&
              /child rows loaded by/.test(error.message)
            )
              rejectAt(`transient top-K ${name}`, error)
            throw new Error(
              `the zero-overshoot replay failed outside the expected rejection: ${String(error)}`,
            )
          }
        }),
    })),
  })

  for (const campaign of campaigns(
    2137,
    `includes-work.ordered-window`,
    WINDOW_RUNS,
  )) {
    // Reach witness: the campaign's own runs must check some forward
    // window moves strictly. A failing run throws before the tally is read,
    // so shrinking never counts.
    ;(() => {
      let strictForwardMoves = 0
      registerIncludesProperty(
        [windowCase],
        {
          ...campaign.options,
          owns: [
            `src/collection/index.ts#createCollection`,
            `src/indexes/btree-index.ts`,
            `src/local-only.ts#localOnlyCollectionOptions`,
            `src/query/live-query-collection.ts#createLiveQueryCollection`,
          ],
          beforeCampaign: () => {
            strictForwardMoves = 0
          },
          afterCampaign: () => {
            oracleAssertion(
              'includes work-counter-oracle comparison 1453',
              () =>
                expect(
                  strictForwardMoves,
                  `strictly checked forward moves`,
                ).toBeGreaterThan(0),
            )
          },
        },
        `a parent window bounds child loading (${campaign.name})`,
        async (testCase) => {
          strictForwardMoves += await checkWindowedIncludeWork(testCase)
        },
        oracleRuns(WINDOW_RUNS) * 100,
      )
    })()
  }
})

/**
 * # Can an ordinary projection carry a large source payload without scanning it?
 *
 * Maintainer request (2026-11-05, issue 2355): restore nested-row performance
 * and the boundary-only metadata decision: ordinary source payload containers
 * stay opaque to compiler metadata discovery, including correlated queries.
 * Result finalization and callback sanitation therefore owe zero descriptor
 * scans of those containers. This is a work budget, not a latency guarantee.
 * The neighboring route-context and virtual-row-input owners retain the laws
 * for private routes, authored values and published metadata attribution.
 *
 * The grammar crosses source, join, QueryRef and union boundaries with explicit,
 * implicit and functional selections, and zero through forty document blocks.
 * Every history checks initial hydration and two full synced replacements. A
 * model reconstructs the expected document from block count and tick, without
 * retaining the document passed to production. A shared checker compares that
 * value and the separate promise that the source document keeps its identity.
 * Descriptor observations count only source payloads, excluding authored output
 * wrappers. They do not measure hashing, user callbacks or adapter work.
 */
const payloadBoundaries = [
  `source`,
  `join`,
  `query-ref`,
  `union`,
  `implicit`,
  `functional`,
  `predicate`,
  `query-ref-where`,
  `query-ref-having`,
  `correlated-inline`,
  `correlated-callback`,
  `correlated-implicit`,
  `correlated-collection`,
  `correlated-group`,
] as const

async function expectPayloadWork(blockCount: number): Promise<void> {
  const reach = requiredIncludesObservations(
    `projection-payload`,
    payloadBoundaries,
  )
  const failures: Array<unknown> = []
  for (const boundary of payloadBoundaries) {
    reach.beginHistory()
    const payloads = new WeakSet<object>()
    const makeDocument = (tick: number) => {
      const blocks = Array.from({ length: blockCount }, (_, id) => {
        const attrs = { indent: id % 3, tick }
        const block = { id, text: `block ${id} at ${tick}`, attrs }
        payloads.add(attrs)
        payloads.add(block)
        return block
      })
      const document = { blocks, tick }
      payloads.add(blocks)
      payloads.add(document)
      return document
    }
    let document = makeDocument(0)
    const source = createControlledCollection(`payload-source`, [
      { id: 1, document },
    ])
    const joined = createControlledCollection(`payload-peer`, [{ id: 1 }])
    const query = (q: InitialQueryBuilder) => {
      const rows = q.from({ row: source.collection })
      const childValue = <TContext extends Context>(
        childQuery: QueryBuilder<TContext>,
      ) =>
        boundary === `correlated-collection`
          ? include(childQuery)
          : toArray(childQuery)
      switch (boundary) {
        case `source`:
          return rows.select(({ row }) => ({
            id: row.id,
            document: row.document,
          }))
        case `join`:
          return rows
            .join({ peer: joined.collection }, ({ row, peer }) =>
              eq(row.id, peer.id),
            )
            .select(({ row }) => ({ id: row.id, document: row.document }))
        case `query-ref`:
          return q
            .from({
              projected: rows.select(({ row }) => ({
                id: row.id,
                document: row.document,
              })),
            })
            .select(({ projected }) => ({
              id: projected.id,
              document: projected.document,
            }))
        case `union`:
          return q.unionAll(
            rows.select(({ row }) => ({ id: row.id, document: row.document })),
            q
              .from({ other: source.collection })
              .where(({ other }) => eq(other.id, 0))
              .select(({ other }) => ({
                id: other.id,
                document: other.document,
              })),
          )
        case `implicit`:
          return rows
        case `functional`:
          return rows.fn.select(({ row }) => ({
            id: row.id,
            document: row.document,
          }))
        case `query-ref-where`:
        case `query-ref-having`: {
          const projected = rows.select(({ row }) => ({
            id: row.id,
            document: row.document,
            $collectionId: `application`,
          }))
          const outer = q.from({ item: projected })
          const filtered =
            boundary === `query-ref-where`
              ? outer.fn.where(({ item }) => item.id === 1)
              : outer.fn.having(({ item }) => item.id === 1)
          return filtered.select(({ item }) => ({
            id: item.id,
            document: item.document,
          }))
        }
        case `correlated-inline`:
        case `correlated-callback`:
        case `correlated-implicit`:
        case `correlated-collection`:
        case `correlated-group`:
          return q.from({ parent: joined.collection }).select(({ parent }) => {
            const children = new Query()
              .from({ child: source.collection })
              .where(({ child }) => eq(child.id, parent.id))
            const selected =
              boundary === `correlated-group`
                ? childValue(
                    children
                      .groupBy(
                        groupKeys(({ child }) => [child.id, child.document]),
                      )
                      .fn.having(() => true)
                      .select(({ child }) => ({
                        id: child.id,
                        document: child.document,
                      })),
                  )
                : boundary === `correlated-implicit`
                  ? childValue(children)
                  : boundary === `correlated-callback`
                    ? childValue(
                        new Query()
                          .from({
                            item: new Query()
                              .from({ raw: source.collection })
                              .select(({ raw }) => ({
                                id: raw.id,
                                document: raw.document,
                                $collectionId: `application`,
                              })),
                          })
                          .where(({ item }) => eq(item.id, parent.id))
                          .fn.select(({ item }) => ({
                            id: item.id,
                            document: item.document,
                          })),
                      )
                    : childValue(
                        children.select(({ child }) => ({
                          id: child.id,
                          document: child.document,
                        })),
                      )
            return {
              id: parent.id,
              kids: selected,
            }
          })
        case `predicate`:
          return rows.fn
            .where(({ row }) => row.id === 1)
            .fn.having(({ row }) => row.id === 1)
            .select(({ row }) => ({ id: row.id, document: row.document }))
      }
    }
    const build = () => createLiveQueryCollection(query)
    let live: ReturnType<typeof build>
    try {
      live = build()
    } catch (cause) {
      const failure = new Error(
        `${boundary}: valid query rejected construction`,
        { cause },
      )
      await cleanupAfterOracle(failure, [
        () => source.collection.cleanup(),
        () => joined.collection.cleanup(),
      ])
      rejectAt(`query construction`, failure)
    }
    let scans = 0
    const getDescriptor = Object.getOwnPropertyDescriptor
    const singularSpy = vi
      .spyOn(Object, `getOwnPropertyDescriptor`)
      .mockImplementation((value, key) => {
        if (typeof value === `object` && value !== null && payloads.has(value))
          scans++
        return getDescriptor(value, key)
      })
    const getDescriptors = Object.getOwnPropertyDescriptors
    const spy = vi
      .spyOn(Object, `getOwnPropertyDescriptors`)
      .mockImplementation((value) => {
        if (typeof value === `object` && value !== null && payloads.has(value))
          scans++
        return getDescriptors(value)
      })
    let primaryFailure: unknown = noPrimaryFailure
    try {
      try {
        await live.preload()
      } catch (cause) {
        rejectAt(
          `preload`,
          new Error(`${boundary}: valid query failed to preload`, { cause }),
        )
      }
      for (const tick of [0, 1, 2]) {
        if (tick > 0) {
          document = makeDocument(tick)
          source.write(`update`, { id: 1, document })
        }
        // The document has no compiler-owned state. Whole-value equality and
        // reference identity remain meaningful at the public Collection cut.
        const observed = (
          boundary.startsWith(`correlated`)
            ? live.toArray.flatMap((row) => {
                const kids = (
                  row as unknown as {
                    kids:
                      | Array<{ id: number; document: unknown }>
                      | { toArray: Array<{ id: number; document: unknown }> }
                  }
                ).kids
                return Array.isArray(kids) ? kids : kids.toArray
              })
            : live.toArray
        ) as ReadonlyArray<{ id: number; document: unknown }>
        if (tick === 0 && observed.length === 1) reach.reach(boundary)
        expectPayloadValue(observed, document, blockCount, tick)
        oracleAssertion('includes work-counter-oracle comparison 1733', () =>
          expect(
            scans,
            `${boundary}: source payload descriptor scans at tick ${tick}`,
          ).toBe(0),
        )
      }
    } catch (error) {
      primaryFailure = error
      failures.push(error)
    } finally {
      spy.mockRestore()
      singularSpy.mockRestore()
      await cleanupAfterOracle(primaryFailure, [
        () => live.cleanup(),
        () => source.collection.cleanup(),
        () => joined.collection.cleanup(),
      ])
    }
  }
  if (failures.length)
    throw new AggregateError(
      failures,
      `payload work: ${failures.map(String).join(`; `)}`,
    )
  reach.assertReached()
}

const payloadProperty = `includes-work.projection-payload`

registerIncludesProperty(
  [fc.integer({ min: 0, max: 40 })],
  {
    property: payloadProperty,
    runs: 8,
    fixedSeed: 2355,
    examples: payloadExamples,
    owns: [
      `src/collection/index.ts#createCollection`,
      `src/indexes/btree-index.ts`,
      `src/local-only.ts#localOnlyCollectionOptions`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
    ],
  },
  `nested source payloads need no metadata descriptor scans (fixed and random)`,
  (blockCount) => {
    // The options are built when the file loads, so each run registers its
    // campaign's route.
    return expectPayloadWork(blockCount)
  },
)
