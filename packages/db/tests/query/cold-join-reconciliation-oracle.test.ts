import { isDeepStrictEqual } from 'node:util'
import { D2 } from '@tanstack/db-ivm'
import fc from 'fast-check'
import { Temporal } from 'temporal-polyfill'
import { describe, expect } from 'vitest'
import { createCollection } from '../../src/collection/index.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import {
  add,
  and,
  coalesce,
  createLiveQueryCollection,
  eq,
  toArray,
} from '../../src/query/index.js'
import { Query, getQueryIR } from '../../src/query/builder/index.js'
import { compileQuery } from '../../src/query/compiler/index.js'
import { createEffect } from '../../src/query/effect.js'
import { PropRef } from '../../src/query/ir.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
  rejectAt,
} from '../oracle-assertion-adapter.js'
import { differs, oracleProperty, pass, violation } from '../oracle-config.js'
import { evaluateReferenceExpression } from '../reference-expression-oracle.js'
import { runTrace } from '../trace-runner.js'
import { flushPromises, withOracleCleanup } from '../utils.js'
import { createControlledCollection } from './includes-oracle-helpers.js'
import { createScopedSource } from './includes-scope-identity-oracle.js'
import { countSourceWork } from './includes-work-counter-support.js'
import {
  checkWithCleanup,
  createEqualitySource,
  sortJoinPairs,
} from './cold-join-support.js'
import type {
  EqualityMode,
  EqualityRow,
  JoinPair,
} from './cold-join-support.js'
import type { BasicExpression } from '../../src/query/ir.js'
import type { Collection } from '../../src/collection/index.js'
import type { LazyCollectionCallbacks } from '../../src/query/compiler/joins.js'
import type { RefLeaf } from '../../src/query/builder/types.js'
import type { InitialQueryBuilder } from '../../src/query/index.js'
import type {
  ChangeMessage,
  LoadSubsetOptions,
  SyncConfig,
} from '../../src/types.js'

/**
 * # Does a cold join reconcile to independent relational truth?
 *
 * A live join may begin before its on-demand child source contains rows. The
 * compiled query must acquire that source, publish the complete join, then keep
 * it equal to a fresh relational recomputation through child deletion,
 * restoration, and route moves. Join equality must follow the same established
 * value classes as predicate equality without merging binary, string, or
 * nullish domains.
 *
 * Plain parent and child arrays plus a Map-based backend form the model. The
 * reference joins matching keys from scratch after each command. The production
 * driver starts with a cold child Collection and observes the actual acquisition,
 * raw batches, reconstructed replica, and live rows across scan and indexed
 * paths. Observation mutants prove that a hidden acquisition, dropped delete,
 * or wrong result is detected independently.
 *
 * The Identity and Initial demand sections of live/ARCHITECTURE.md authorize
 * the equality and acquisition laws. The test-only replica folds public change
 * messages; it does not represent an internal Collection or D2 relation.
 * The compound section extends equality and source-history coverage to AND.
 * Demand minimization remains outside this contract. The
 * cold witness requires real acquisition and correct rows, not a particular
 * optimization plan.
 */

type Parent = { id: number; name: string }
type Child = { id: number; parentId: number; amount: number }
type Joined = { id: number; parentId: number; name: string; amount: number }
type Step = { type: `delete`; id: number } | { type: `put`; row: Child }
type ObservationMutant = `hide-acquisition` | `drop-delete` | `wrong-result`

const parents: ReadonlyArray<Parent> = [
  { id: 1, name: `Ada` },
  { id: 2, name: `Grace` },
]
const initial: ReadonlyArray<Child> = [
  { id: 10, parentId: 1, amount: 1 },
  { id: 20, parentId: 1, amount: 2 },
  { id: 30, parentId: 2, amount: 3 },
]
const plain = ({ id, parentId, name, amount }: Joined): Joined => ({
  id,
  parentId,
  name,
  amount,
})
const ordered = (rows: Iterable<Joined>) =>
  [...rows].map(plain).sort((a, b) => a.id - b.id)

/**
 * The cold-join model: each parent's name joins every child that names it,
 * computed from a plain Map of the children that the history has written. The
 * model never reads the live Collection, so it predicts the complete joined
 * result after each step.
 */
function expectedColdJoinRows(
  model: ReadonlyMap<number, Child>,
): Array<Joined> {
  return parents.flatMap((parent) =>
    [...model.values()]
      .filter((child) => child.parentId === parent.id)
      .map((child) => ({
        id: child.id,
        parentId: parent.id,
        name: parent.name,
        amount: child.amount,
      })),
  )
}

async function runColdJoin(
  steps: ReadonlyArray<Step>,
  mutant?: ObservationMutant,
) {
  const model = new Map(initial.map((row) => [row.id, { ...row }]))
  const backend = new Map(initial.map((row) => [row.id, { ...row }]))
  const installed = new Set<number>()
  const calls: Array<{ rows: Array<Child> }> = []
  const batches: Array<Array<ChangeMessage<Joined>>> = []
  const replica = new Map<string | number, Joined>()
  let sync!: Parameters<SyncConfig<Child>[`sync`]>[0]
  const parentSource = createCollection<Parent>({
    getKey: (row) => row.id,
    autoIndex: `eager`,
    defaultIndexType: BTreeIndex,
    sync: {
      sync: ({ begin, write, commit, markReady }) => {
        begin()
        for (const row of parents) write({ type: `insert`, value: { ...row } })
        commit()
        markReady()
      },
    },
  })
  const children = createCollection<Child>({
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    autoIndex: `eager`,
    defaultIndexType: BTreeIndex,
    sync: {
      sync: (actions) => {
        sync = actions
        actions.markReady()
        return {
          loadSubset: (options) => {
            if (
              options.where ||
              options.orderBy ||
              options.cursor ||
              options.limit !== undefined ||
              (options.offset !== undefined && options.offset !== 0)
            )
              throw new Error(
                `cold join fixture requires a whole-source demand`,
              )
            // This join acquires the full child source. Demand minimization is
            // not a contract; the witness is that cold acquisition really runs.
            const rows = [...backend.values()]
            calls.push({
              rows: rows.map((row) => ({ ...row })),
            })
            actions.begin()
            for (const row of rows) {
              if (installed.has(row.id)) continue
              installed.add(row.id)
              actions.write({ type: `insert`, value: { ...row } })
            }
            const applied = actions.commit()
            return applied === true ? true : applied
          },
          // This bounded provider retains cached rows on release. There is no
          // external transport resource; lease eviction is a different oracle.
          unloadSubset: () => {},
        }
      },
    },
  })
  const live = createLiveQueryCollection((q) =>
    q
      .from({ parent: parentSource })
      .innerJoin({ child: children }, ({ parent, child }) =>
        eq(parent.id, child.parentId),
      )
      .select(({ parent, child }) => ({
        id: child.id,
        parentId: parent.id,
        name: parent.name,
        amount: child.amount,
      })),
  )
  let subscription: ReturnType<typeof live.subscribeChanges> | undefined
  await runTrace({
    steps,
    driver: {
      setup: () => undefined,
      start: async () => {
        oracleAssertion(`cold child source before acquisition`, () =>
          expect(children.size).toBe(0),
        )
        oracleAssertion(`cold provider before preload`, () =>
          expect(calls).toEqual([]),
        )
        await parentSource.preload()
        // Never preload the child collection: the compiled join must acquire it.
        subscription = live.subscribeChanges(
          (changes) => {
            const captured = changes.map((change) => ({
              ...change,
              value: plain(change.value),
              ...(change.previousValue && {
                previousValue: plain(change.previousValue),
              }),
            }))
            batches.push(captured)
            for (const change of captured) {
              if (change.type === `delete`) {
                if (mutant !== `drop-delete`) replica.delete(change.key)
              } else replica.set(change.key, change.value)
            }
          },
          { includeInitialState: true },
        )
        await live.preload()
      },
      apply: async (step) => {
        if (step.type === `delete`) {
          model.delete(step.id)
          const previous = backend.get(step.id)
          backend.delete(step.id)
          if (!previous || !installed.delete(step.id)) return
          sync.begin()
          sync.write({ type: `delete`, value: { ...previous } })
        } else {
          model.set(step.row.id, { ...step.row })
          backend.set(step.row.id, { ...step.row })
          sync.begin()
          sync.write({
            type: installed.has(step.row.id) ? `update` : `insert`,
            value: { ...step.row },
          })
          installed.add(step.row.id)
        }
        await sync.commit()
      },
      cleanup: async () => {
        const outcomes = await Promise.allSettled(
          [
            () => subscription?.unsubscribe(),
            () => live.cleanup(),
            () => children.cleanup(),
            () => parentSource.cleanup(),
          ].map((cleanup) => Promise.resolve().then(cleanup)),
        )
        const errors = outcomes.flatMap((outcome) =>
          outcome.status === `rejected` ? [outcome.reason] : [],
        )
        if (errors.length)
          throw new AggregateError(errors, `cold join cleanup failed`)
      },
    },
    projection: {
      observe: () => {
        const rows = ordered(live.values())
        if (mutant === `wrong-result` && rows.length) rows[0]!.amount++
        return {
          rows,
          replica: ordered(replica.values()),
          calls: mutant === `hide-acquisition` ? [] : calls,
        }
      },
      recompute: () => expectedColdJoinRows(model),
      assertEqual: (actual, expected) => {
        oracleAssertion(
          `a nonempty cold acquisition must reach the provider`,
          () =>
            expect(
              actual.calls.some((call) => call.rows.length > 0),
              `a nonempty cold acquisition must reach the provider`,
            ).toBe(true),
        )
        oracleAssertion(`first cold acquisition rows`, () =>
          expect(actual.calls[0]?.rows).toEqual(initial),
        )
        oracleAssertion(`cold public rows after applied step`, () =>
          expect(actual.rows).toEqual(ordered(expected)),
        )
        oracleAssertion(`cold event replica after applied step`, () =>
          expect(actual.replica).toEqual(ordered(expected)),
        )
        return undefined
      },
    },
  })
  return batches
}

/**
 * Join-equality contract: a compiled equality join must agree with the
 * predicate evaluator over the established ValueIdentity domains. The
 * independent predicate source prevents shared indexes from satisfying path
 * reach. Binary/string and nullish controls, replacement histories, raw lazy
 * demand, and off/eager index modes guard the historical key-normalization
 * defect without claiming compound join syntax.
 */
const equalityJoinCases = [
  {
    label: `scalar strings`,
    createValues: () => ({ left: `match`, right: `match`, other: `other` }),
  },
  {
    label: `small binary values`,
    createValues: () => ({
      left: new Uint8Array(16).fill(7),
      right: new Uint8Array(16).fill(7),
      other: new Uint8Array(16).fill(8),
    }),
  },
  {
    label: `large binary values`,
    createValues: () => ({
      left: new Uint8Array(200).fill(7),
      right: new Uint8Array(200).fill(7),
      other: new Uint8Array(200).fill(8),
    }),
  },
  {
    label: `Uint8Array and Buffer values`,
    createValues: () => ({
      left: new Uint8Array(16).fill(7),
      right: Buffer.alloc(16, 7),
      other: new Uint8Array(16).fill(8),
    }),
  },
  {
    label: `Date timestamps`,
    createValues: () => ({
      left: new Date(1),
      right: new Date(1),
      other: new Date(2),
    }),
  },
  {
    label: `Temporal values`,
    createValues: () => ({
      left: Temporal.PlainDate.from(`2024-04-05`),
      right: Temporal.PlainDate.from(`2024-04-05`),
      other: Temporal.PlainDate.from(`2024-04-06`),
    }),
  },
  {
    label: `BigInt values`,
    createValues: () => ({
      left: 9007199254740993n,
      right: 9007199254740993n,
      other: 1n,
    }),
  },
  {
    label: `NaN values`,
    createValues: () => ({ left: Number.NaN, right: Number.NaN, other: 0 }),
  },
  {
    label: `non-finite numbers`,
    createValues: () => ({
      left: Number.POSITIVE_INFINITY,
      right: Number.POSITIVE_INFINITY,
      other: Number.NEGATIVE_INFINITY,
    }),
  },
  {
    label: `opaque shared references`,
    createValues: () => {
      const shared = { code: 1 }
      return { left: shared, right: shared, other: { code: 1 } }
    },
  },
] as const

/**
 * The differential check: a compiled equality join must publish the same rows
 * as a predicate over the same value. The predicate collection is a second
 * formulation of the equality law, so a shared index cannot make the two agree
 * by construction.
 */
function expectEqualityJoinMatchesPredicate(
  joined: { readonly toArray: ReadonlyArray<{ id: number }> },
  filtered: { readonly toArray: ReadonlyArray<{ id: number }> },
): void {
  expect(joined.toArray.map(({ id }) => ({ id }))).toEqual(
    filtered.toArray.map(({ id }) => ({ id })),
  )
}

// The production driver of one equality-join case: an equality join and an
// equality predicate over the same values, compared by
// `expectEqualityJoinMatchesPredicate`.
async function runEqualityJoinCase(
  autoIndex: EqualityMode,
  { label, createValues }: (typeof equalityJoinCases)[number],
): Promise<void> {
  const { left: leftValue, right: rightValue, other } = createValues()
  const left = createEqualitySource<EqualityRow>(
    `equality-left-${label}`,
    [{ id: 1, value: leftValue }],
    autoIndex,
  )
  const rightRows = [
    { id: 10, value: rightValue },
    { id: 20, value: other },
  ]
  const right = createEqualitySource<EqualityRow>(
    `equality-right-${label}`,
    rightRows,
    autoIndex,
  )
  const predicateRight = createEqualitySource<EqualityRow>(
    `equality-predicate-${label}`,
    rightRows,
    autoIndex,
  )
  const joined = createLiveQueryCollection({
    startSync: true,
    query: (q) =>
      q
        .from({ left })
        .innerJoin({ right }, ({ left: l, right: r }) => eq(l.value, r.value))
        .select(({ right: row }) => ({ id: row.id })),
  })
  const filtered = createLiveQueryCollection({
    startSync: true,
    query: (q) =>
      q
        .from({ right: predicateRight })
        .where(({ right: row }) => eq(row.value, leftValue))
        .select(({ right: row }) => ({ id: row.id })),
  })

  await checkWithCleanup(
    async () => {
      await Promise.all([joined.preload(), filtered.preload()])
      const expected = [{ id: 10 }]
      expect(joined.toArray, `${label} join result`).toMatchObject(expected)
      expect(filtered.toArray, `${label} predicate result`).toMatchObject(
        expected,
      )
      expectEqualityJoinMatchesPredicate(joined, filtered)
      if (autoIndex === `eager`)
        expect(
          right.indexes.size,
          `${label} join auto-index reach`,
        ).toBeGreaterThan(0)
      else expect(right.indexes.size, `${label} join scan path`).toBe(0)
    },
    joined,
    filtered,
    predicateRight,
    right,
    left,
  )
}

// The rows of `equalityJoinCases` create their values, so a history names its
// case by label.
const equalityJoinCasesByLabel = new Map<
  string,
  (typeof equalityJoinCases)[number]
>(equalityJoinCases.map((row) => [row.label, row]))
oracleProperty({
  id: `cold-join.equality-predicate`,
  law: {
    statement: `A compiled equality join publishes the same rows as an equality predicate over the same value, on the scan and auto-index paths.`,
    authority: `ARCHITECTURE.md Identity; the established predicate equality classes stated above.`,
    limits: `The finite equality-class cases above, each with auto-indexing off and eager, at preload.`,
  },
  owns: [
    'src/collection/index.ts#createCollection',
    'src/indexes/btree-index.ts',
    'src/query/live-query-collection.ts#createLiveQueryCollection',
  ],
  histories: ([`off`, `eager`] as const).flatMap((autoIndex) =>
    equalityJoinCases.map(({ label }) => ({ autoIndex, label })),
  ),
  label: ({ autoIndex, label }) =>
    `join equality oracle with auto-index ${autoIndex}: ${label} joins agree with equality predicates`,
  resolve: ({ autoIndex, label }) => ({
    autoIndex,
    row: equalityJoinCasesByLabel.get(label)!,
  }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(`cold-join.equality-predicate`, plan, observe, () =>
      runEqualityJoinCase(plan.autoIndex, plan.row),
    ),
  check: forwardAssertionJudgment,
})

const history: ReadonlyArray<Step> = [
  { type: `delete`, id: 10 },
  { type: `put`, row: { id: 10, parentId: 2, amount: 7 } },
  { type: `put`, row: { id: 20, parentId: 2, amount: 8 } },
  { type: `delete`, id: 30 },
  { type: `put`, row: { id: 20, parentId: 1, amount: 9 } },
]
// History grammar: start with three unique child keys, then delete any key or
// put one keyed replacement. Deleting an absent key is a legal no-op. The
// fixed prefix reconstructs delete, restore, and both directions of a route
// move; random tails add a fresh key (40), repeated replacements, and absent
// deletes. Removing delete loses retraction; removing put loses restoration
// and route movement; fixing parentId loses movement; excluding key 40 loses
// fresh insertion. The bounded tail uses keys 10/20/30/40, parent IDs 1/2,
// amounts -5..5, and lengths 0..15. It excludes simultaneous duplicate child
// keys, which a keyed Collection cannot represent, and unmatched parent IDs.
const coldJoinProperty = `cold-join.reconciliation`
// The original random tail follows the same fixed route-move prefix. The
// assertion adapter retains the complete recomputation and event-replica check.
const coldStepArbitrary: fc.Arbitrary<Step> = fc.oneof(
  fc
    .constantFrom(10, 20, 30, 40)
    .map((id) => ({ type: `delete` as const, id })),
  fc
    .record({
      id: fc.constantFrom(10, 20, 30, 40),
      parentId: fc.integer({ min: 1, max: 2 }),
      amount: fc.integer({ min: -5, max: 5 }),
    })
    .map((row) => ({ type: `put` as const, row })),
)
oracleProperty({
  id: coldJoinProperty,
  law: {
    statement: `Cold acquisition and every applied child change agree with independent relational recomputation and the event replica.`,
    authority: `ARCHITECTURE.md Identity and Initial demand; the existing cold-join law above.`,
    limits: `The unchanged fixed route-move prefix and zero-to-fifteen-step tail; controlled whole-source acquisition, without demand minimization or provider I/O claims.`,
  },
  owns: [
    'src/collection/index.ts#createCollection',
    'src/indexes/btree-index.ts',
    'src/query/live-query-collection.ts#createLiveQueryCollection',
  ],
  histories: {
    arbitrary: fc.array(coldStepArbitrary, { minLength: 0, maxLength: 15 }),
    runs: 50,
    fixedSeeds: [941207],
    states: [],
    constructed: [],
  },
  resolve: (steps) => ({ steps }),
  model: recordedAssertionJudgment,
  driver: (plan: { steps: Array<Step> }, observe) =>
    recordAssertionJudgment(coldJoinProperty, plan, observe, async () => {
      await runColdJoin([...history, ...plan.steps])
    }),
  check: forwardAssertionJudgment,
})
// The fixed route-move prefix alone: it must delete at least twice, and an
// observation mutant of the real trace checker must fail it.
async function runColdJoinPrefix(): Promise<void> {
  const batches = await runColdJoin(history)
  expect(
    batches.flat().filter((change) => change.type === `delete`).length,
  ).toBeGreaterThanOrEqual(2)
}
oracleProperty({
  id: `cold-join.reconciliation-fixed`,
  law: {
    statement: `Cold acquisition and every applied child change agree with independent relational recomputation and the event replica.`,
    authority: `ARCHITECTURE.md Identity and Initial demand; the existing cold-join law above.`,
    limits: `The fixed route-move prefix with no tail, which must reach deletion twice.`,
  },
  owns: [
    'src/collection/index.ts#createCollection',
    'src/indexes/btree-index.ts',
    'src/query/live-query-collection.ts#createLiveQueryCollection',
  ],
  histories: [
    `reconciles cold join acquisition, deletion, restoration and route moves`,
  ],
  label: (name) => name,
  resolve: (name) => ({ name }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(coldJoinProperty, plan, observe, () =>
      runColdJoinPrefix(),
    ),
  check: forwardAssertionJudgment,
  // Each mutant must fail the real trace checker with a trace assertion
  // whose cause is an assertion failure, exactly as its old witness required.
  calibrations: (
    [`hide-acquisition`, `drop-delete`, `wrong-result`] as const
  ).map((mutant) => ({
    name: `rejects ${mutant} through the real cold join trace checker`,
    law: coldJoinProperty,
    driver: (plan: { name: string }, observe) =>
      recordAssertionJudgment(coldJoinProperty, plan, observe, async () => {
        try {
          await runColdJoin(history, mutant)
        } catch (error) {
          if (
            error instanceof Error &&
            error.name === `TraceAssertionError` &&
            error.cause instanceof Error &&
            error.cause.name === `AssertionError`
          )
            rejectAt(`calibration ${mutant}`, error)
          throw error
        }
      }),
  })),
})

/**
 * Compound joins extend the same equality law to a nonempty conjunction. Every
 * operand must be TRUE; UNKNOWN never matches, and outer joins preserve each
 * unmatched source row. The feature request authorizes AND-of-equality syntax;
 * ARCHITECTURE.md's Identity law supplies each operand's established meaning.
 *
 * The model below joins integer labels from an explicit equality-class table.
 * Labels are a test abstraction for values, not production keys. It never
 * calls the evaluator, normalizer, identity encoder, or join compiler.
 *
 * The grammar varies two/three terms, nested AND, term order, operand reversal,
 * all four join types, scan/index paths, and eager/cold joined sources. Histories put,
 * replace, delete and restore keyed rows; removing an absent key is a no-op in
 * the driver. The cold provider applies each direct-field IN request to its
 * finite table. This proves candidate acquisition and row truth, not globally
 * minimal demand, provider I/O, eviction, or asynchronous settlement.
 * A positive acquisition witness requires a satisfiable left tuple. A nullish
 * component prevents a match and may require no acquisition, in any term order.
 * Reads and a replica reconstructed from public events are checked after
 * preload and each applied sync transaction. No optimistic or replay law is
 * claimed here. Correlated parent transport has its own includes oracle.
 */
type CompoundRow = {
  id: number
  a: unknown
  b: number | null
  c: number
  revision: number
}
type CompoundModelRow = {
  id: number
  atom: number
  b: number | null
  c: number
}
type CompoundJoin = `inner` | `left` | `right` | `full`
type CompoundStep = {
  side: `left` | `right`
  row: CompoundModelRow
  remove: boolean
}
type CompoundHistory = {
  left: Array<CompoundModelRow>
  right: Array<CompoundModelRow>
  steps: Array<CompoundStep>
  join: CompoundJoin
  width: 2 | 3
  atomFirst: boolean
  nested: boolean
  reversed: boolean
  autoIndex: EqualityMode
  cold: boolean
}

function compoundAtoms(): Array<{ value: unknown; group: string | null }> {
  const shared = { code: 1 }
  const symbol = Symbol(`key`)
  return [
    { value: 0, group: `zero` },
    { value: -0, group: `zero` },
    { value: new Date(0), group: `zero` },
    { value: new Date(0).toISOString(), group: `date-string` },
    { value: NaN, group: `nan` },
    { value: new Date(NaN), group: `nan` },
    { value: Infinity, group: `positive-infinity` },
    { value: -Infinity, group: `negative-infinity` },
    { value: 1n, group: `bigint` },
    { value: `1`, group: `string` },
    { value: 1, group: `number` },
    { value: shared, group: `shared-object` },
    { value: shared, group: `shared-object` },
    { value: { code: 1 }, group: `other-object` },
    { value: symbol, group: `shared-symbol` },
    { value: symbol, group: `shared-symbol` },
    { value: Symbol(`key`), group: `other-symbol` },
    { value: new Uint8Array([1, 2]), group: `bytes` },
    { value: new Uint8Array([1, 2]), group: `bytes` },
    { value: Temporal.PlainDate.from(`2024-04-05`), group: `temporal` },
    { value: Temporal.PlainDate.from(`2024-04-05`), group: `temporal` },
    { value: null, group: null },
    { value: undefined, group: null },
  ]
}

// Independent nested loops retain multiplicity and explicitly add unmatched
// rows. Swapping term order or operand direction cannot change this result.
function compoundPairs(
  scenario: Pick<CompoundHistory, `join` | `width`>,
  left: Iterable<CompoundModelRow>,
  right: Iterable<CompoundModelRow>,
  groups: Array<string | null>,
): Array<JoinPair> {
  const pairs: Array<JoinPair> = []
  const rightRows = [...right]
  const matchedRight = new Set<number>()
  for (const l of left) {
    const matches = rightRows.filter(
      (r) =>
        groups[l.atom] !== null &&
        groups[l.atom] === groups[r.atom] &&
        l.b !== null &&
        l.b === r.b &&
        (scenario.width === 2 || l.c === r.c),
    )
    for (const r of matches) {
      pairs.push([l.id, r.id])
      matchedRight.add(r.id)
    }
    if (
      matches.length === 0 &&
      (scenario.join === `left` || scenario.join === `full`)
    )
      pairs.push([l.id, undefined])
  }
  if (scenario.join === `right` || scenario.join === `full`) {
    for (const r of rightRows) {
      if (!matchedRight.has(r.id)) pairs.push([undefined, r.id])
    }
  }
  return sortJoinPairs(pairs)
}

// The controlled adapter interprets only the direct-field IN requests in this
// grammar. It uses the independent atom labels for equality, never the compiler
// evaluator. A malformed request fails at the adapter boundary; a wrong field
// or value loads the wrong rows and must fail the public-pair comparison.
function compoundDemandMatches(
  where: LoadSubsetOptions[`where`],
  row: CompoundModelRow,
  atoms: ReturnType<typeof compoundAtoms>,
): boolean {
  if (!where) return true
  if (where.type !== `func` || where.name !== `in`)
    throw new Error(`unexpected compound demand predicate`)
  const [field, values] = where.args
  if (
    field?.type !== `ref` ||
    field.path.length !== 1 ||
    values?.type !== `val` ||
    !Array.isArray(values.value)
  )
    throw new Error(`unexpected compound demand operands`)
  const name = field.path[0]
  if (name === `a`) {
    const expected = atoms[row.atom]!.group
    return (
      expected !== null &&
      values.value.some(
        (value: unknown) =>
          atoms.find((atom) => Object.is(atom.value, value))?.group ===
          expected,
      )
    )
  }
  if (name === `b` || name === `c`)
    return row[name] != null && values.value.includes(row[name])
  throw new Error(`unexpected compound demand field`)
}

async function runCompoundHistory(
  scenario: CompoundHistory,
  mutant?: `hide-acquisition`,
): Promise<void> {
  const atoms = compoundAtoms()
  const model = {
    left: new Map(scenario.left.map((row) => [row.id, row])),
    right: new Map(scenario.right.map((row) => [row.id, row])),
  }
  let revision = 0
  const toRow = (row: CompoundModelRow): CompoundRow => ({
    id: row.id,
    a: atoms[row.atom]!.value,
    b: row.b,
    c: row.c,
    revision: revision++,
  })
  const actions: Partial<
    Record<
      `left` | `right`,
      Parameters<SyncConfig<CompoundRow, number>[`sync`]>[0]
    >
  > = {}
  let acquisitions = 0
  const installed = { left: new Set<number>(), right: new Set<number>() }
  const makeSource = (side: `left` | `right`) =>
    createCollection<CompoundRow, number>({
      getKey: (row) => row.id,
      autoIndex: scenario.autoIndex,
      defaultIndexType: scenario.autoIndex === `eager` ? BTreeIndex : undefined,
      syncMode: scenario.cold && side === `right` ? `on-demand` : `eager`,
      sync: {
        sync: (sync) => {
          actions[side] = sync
          const publish = (where?: LoadSubsetOptions[`where`]) => {
            sync.begin()
            for (const row of model[side].values()) {
              if (
                installed[side].has(row.id) ||
                !compoundDemandMatches(where, row, atoms)
              )
                continue
              installed[side].add(row.id)
              sync.write({ type: `insert`, value: toRow(row) })
            }
            return sync.commit()
          }
          if (!(scenario.cold && side === `right`)) publish()
          sync.markReady()
          return {
            loadSubset: (options) => {
              acquisitions++
              return publish(options.where)
            },
          }
        },
      },
    })
  const left = makeSource(`left`)
  const right = makeSource(`right`)
  // Construction belongs inside cleanup ownership: the RED implementation
  // rejects the public syntax before a live-query Collection exists.
  let cleanupLive = () => Promise.resolve()
  let subscription: ReturnType<Collection[`subscribeChanges`]> | undefined
  const replica = new Map<string | number, JoinPair>()
  await checkWithCleanup(
    async () => {
      const live = createLiveQueryCollection((q) =>
        q
          .from({ left })
          .join(
            { right },
            ({ left: l, right: r }) => {
              const a = scenario.reversed ? eq(r.a, l.a) : eq(l.a, r.a)
              const b = scenario.reversed ? eq(l.b, r.b) : eq(r.b, l.b)
              const c = eq(l.c, r.c)
              const [first, second] = scenario.atomFirst ? [a, b] : [b, a]
              if (scenario.width === 2) return and(first, second)
              if (scenario.nested) return and(first, and(second, c))
              return and(first, second, c)
            },
            scenario.join,
          )
          .select(({ left: l, right: r }) => ({ leftId: l.id, rightId: r.id })),
      )
      cleanupLive = () => live.cleanup()
      subscription = live.subscribeChanges(
        (changes) => {
          for (const change of changes) {
            if (change.type === `delete`) replica.delete(change.key)
            else
              replica.set(change.key, [
                change.value.leftId,
                change.value.rightId,
              ])
          }
        },
        { includeInitialState: true },
      )
      const check = () => {
        const expected = compoundPairs(
          scenario,
          model.left.values(),
          model.right.values(),
          atoms.map((atom) => atom.group),
        )
        oracleAssertion(`compound public pairs`, () =>
          expect(
            sortJoinPairs(live.toArray.map((row) => [row.leftId, row.rightId])),
            `compound public pairs`,
          ).toEqual(expected),
        )
        oracleAssertion(`compound event replica`, () =>
          expect(
            sortJoinPairs([...replica.values()]),
            `compound event replica`,
          ).toEqual(expected),
        )
        oracleAssertion(`compound public multiplicity`, () =>
          expect(live.size).toBe(expected.length),
        )
      }
      await live.preload()
      check()
      if (
        scenario.cold &&
        scenario.left.some(
          (row) => atoms[row.atom]!.group !== null && row.b !== null,
        )
      )
        oracleAssertion(`cold source acquisition`, () =>
          expect(
            mutant === `hide-acquisition` ? 0 : acquisitions,
            `cold source acquisition`,
          ).toBeGreaterThan(0),
        )
      for (const step of scenario.steps) {
        const { side, row, remove } = step
        const sync = actions[side]!
        if (remove) model[side].delete(row.id)
        else model[side].set(row.id, row)
        sync.begin()
        if (remove) {
          if (installed[side].delete(row.id))
            sync.write({ type: `delete`, value: toRow(row) })
        } else {
          sync.write({
            type: installed[side].has(row.id) ? `update` : `insert`,
            value: toRow(row),
          })
          installed[side].add(row.id)
        }
        await sync.commit()
        check()
      }
    },
    {
      cleanup: async () => {
        subscription?.unsubscribe()
        await cleanupLive()
      },
    },
    left,
    right,
  )
}

/**
 * The checks are the cold-join driver, the compound driver, and the
 * differential equality check. The models are the cold-join recomputation and
 * the compound nested-loop model. Each driver builds its own expectation from
 * the scenario it runs, so the caller supplies inputs, not expected rows.
 */

// All atom classes occur in the initial matrix. Partial matches differ only
// in the last term; nulls occur in both tuple positions. The fixed scenario
// leaves, restores, deletes and reinserts a match on each side.
const compoundBoundaryRows = compoundAtoms().map((_, atom) => ({
  id: atom,
  atom,
  b: 1,
  c: 1,
}))
const compoundWitness: CompoundHistory = {
  left: [...compoundBoundaryRows, { id: 30, atom: 10, b: null, c: 1 }],
  right: [
    ...compoundBoundaryRows,
    { id: 30, atom: 10, b: null, c: 1 },
    { id: 31, atom: 10, b: 1, c: 2 },
  ],
  steps: [
    { side: `left`, row: { id: 10, atom: 10, b: 2, c: 1 }, remove: false },
    { side: `right`, row: { id: 10, atom: 10, b: 2, c: 1 }, remove: false },
    { side: `left`, row: { id: 10, atom: 10, b: 2, c: 1 }, remove: true },
    { side: `left`, row: { id: 10, atom: 10, b: 2, c: 1 }, remove: false },
    { side: `right`, row: { id: 10, atom: 10, b: 2, c: 1 }, remove: true },
    { side: `right`, row: { id: 10, atom: 10, b: 2, c: 1 }, remove: false },
  ],
  join: `inner`,
  width: 3,
  atomFirst: true,
  nested: true,
  reversed: true,
  autoIndex: `off`,
  cold: false,
}

// Named compound histories, which the generated grammar cannot take back: its
// rows hold only ids 0 to 3, and the witness holds ids up to 31. Each replays
// through `runCompoundHistory` under its old test name.
const compoundFixedHistories: Array<{
  name: string
  scenario: CompoundHistory
}> = [
  ...([`off`, `eager`] as const).flatMap((autoIndex) =>
    [false, true].map((atomFirst) => ({
      name: `loads the matching compound tuple: index=${autoIndex}, atomFirst=${atomFirst}`,
      scenario: {
        ...compoundWitness,
        left: [{ id: 1, atom: 10, b: 7, c: 9 }],
        right: [{ id: 2, atom: 10, b: 7, c: 9 }],
        steps: [],
        join: `left` as const,
        autoIndex,
        atomFirst,
        cold: true,
      },
    })),
  ),
  // A nullish component makes the whole tuple unsatisfiable, regardless of
  // term order. Such a row may need no acquisition. The nonnull neighbor must
  // acquire even when the empty right source gives the same unmatched output.
  ...([`off`, `eager`] as const).flatMap((autoIndex) =>
    [false, true].flatMap((atomFirst) =>
      [0, 21].flatMap((atom) =>
        [null, 0].map((b) => ({
          name: `compound demand premise: checks nullish and satisfiable tuples: index=${autoIndex}, atomFirst=${atomFirst}, atom=${atom}, b=${b}`,
          scenario: {
            ...compoundWitness,
            left: [{ id: 0, atom, b, c: 0 }],
            right: [],
            steps: [],
            join: `left` as const,
            width: 2 as const,
            atomFirst,
            autoIndex,
            cold: true,
          },
        })),
      ),
    ),
  ),
  ...[
    { name: `distinct objects`, leftAtom: 11, rightAtom: 13 },
    { name: `opposite infinities`, leftAtom: 6, rightAtom: 7 },
    { name: `Date and ISO string`, leftAtom: 2, rightAtom: 3 },
    { name: `bigint`, leftAtom: 8, rightAtom: 8 },
  ].map(({ name, leftAtom, rightAtom }) => ({
    name: `preserves compound ${name} equality`,
    scenario: {
      ...compoundWitness,
      atomFirst: false,
      left: [{ id: 1, atom: leftAtom, b: 1, c: 1 }],
      right: [{ id: 2, atom: rightAtom, b: 1, c: 1 }],
      steps: [],
    },
  })),
  ...([`inner`, `left`, `right`, `full`] as const).flatMap((join) =>
    [false, true].map((cold) => ({
      name: `preserves all equality classes through ${join} histories, cold=${cold}`,
      scenario: { ...compoundWitness, join, cold },
    })),
  ),
]

// The satisfiable tuple that a hidden acquisition must not pass, as its old
// witness built it.
const hiddenAcquisitionWitness = (
  autoIndex: EqualityMode,
): CompoundHistory => ({
  ...compoundWitness,
  left: [{ id: 0, atom: 0, b: 0, c: 0 }],
  right: [],
  steps: [],
  join: `left`,
  width: 2,
  atomFirst: false,
  autoIndex,
  cold: true,
})

describe(`compound join relational oracle`, () => {
  oracleProperty({
    id: `cold-join.compound-fixed`,
    law: {
      statement: `Every component equality is TRUE for a compound match, with exact unmatched rows and event multiplicity for the selected join.`,
      authority: `ARCHITECTURE.md Identity and Initial demand; the compound relational law above.`,
      limits: `Named histories that the generated grammar cannot take back: the matching, nullish, equality-class, and all-class witnesses above.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
    ],
    histories: compoundFixedHistories,
    label: ({ name }) => name,
    resolve: ({ scenario }) => ({ scenario }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`cold-join.compound`, plan, observe, () =>
        runCompoundHistory(plan.scenario),
      ),
    check: forwardAssertionJudgment,
    // A hidden acquisition must fail the acquisition comparison on the
    // satisfiable tuple its old witness used, with the old message.
    calibrations: ([`off`, `eager`] as const).map((autoIndex) => ({
      name: `rejects a hidden acquisition for a satisfiable tuple, index=${autoIndex}`,
      law: `cold-join.compound`,
      driver: (plan: { scenario: CompoundHistory }, observe) =>
        recordAssertionJudgment(
          `cold-join.compound`,
          plan,
          observe,
          async () => {
            const witness = isDeepStrictEqual(
              plan.scenario,
              hiddenAcquisitionWitness(autoIndex),
            )
            try {
              await runCompoundHistory(
                plan.scenario,
                witness ? `hide-acquisition` : undefined,
              )
            } catch (error) {
              if (
                witness &&
                error instanceof Error &&
                error.message.includes(`cold source acquisition`)
              )
                rejectAt(`calibration hide-acquisition ${autoIndex}`, error)
              throw error
            }
          },
        ),
    })),
  })

  const property = `cold-join.compound`
  const rowArbitrary = fc.record({
    id: fc.integer({ min: 0, max: 3 }),
    atom: fc.integer({ min: 0, max: compoundBoundaryRows.length - 1 }),
    b: fc.constantFrom<number | null>(0, 1, null),
    c: fc.integer({ min: 0, max: 1 }),
  })
  oracleProperty({
    id: property,
    law: {
      statement: `Every component equality is TRUE for a compound match, with exact unmatched rows and event multiplicity for the selected join.`,
      authority: `ARCHITECTURE.md Identity and Initial demand; the compound relational law above.`,
      limits: `The unchanged two-or-three-term grammar with bounded keyed histories, scan/index and eager/cold paths; no optimistic or replay claim.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
    ],
    histories: {
      arbitrary: fc.record({
        left: fc.uniqueArray(rowArbitrary, {
          selector: (row) => row.id,
          maxLength: 4,
        }),
        right: fc.uniqueArray(rowArbitrary, {
          selector: (row) => row.id,
          maxLength: 4,
        }),
        steps: fc.array(
          fc.record({
            side: fc.constantFrom<`left` | `right`>(`left`, `right`),
            row: rowArbitrary,
            remove: fc.boolean(),
          }),
          { maxLength: 8 },
        ),
        join: fc.constantFrom<CompoundJoin>(`inner`, `left`, `right`, `full`),
        width: fc.constantFrom<2 | 3>(2, 3),
        atomFirst: fc.boolean(),
        nested: fc.boolean(),
        reversed: fc.boolean(),
        autoIndex: fc.constantFrom<EqualityMode>(`off`, `eager`),
        cold: fc.boolean(),
      }),
      runs: 60,
      fixedSeeds: [861593],
      states: [],
      constructed: [],
    },
    resolve: (scenario) => ({ scenario }),
    model: recordedAssertionJudgment,
    driver: (plan: { scenario: CompoundHistory }, observe) =>
      recordAssertionJudgment(property, plan, observe, () =>
        runCompoundHistory(plan.scenario),
      ),
    check: forwardAssertionJudgment,
  })
})

/** A windowed QueryRef contributes its already-windowed relation to a join.
 * Running a keyed acquisition before an inner limit, offset, or findOne can
 * replace a globally preceding row with a matching one. A transparent
 * projection over that QueryRef cannot change this operator order.
 */
const coldJoinWindows = [`plain`, `limit`, `offset`, `findOne`] as const
const coldJoinPlacements = [
  `joined`,
  `computed key`,
  `join chain`,
  `wrapped`,
  `main`,
  `wrapped main`,
  `source union`,
  `computed source union`,
  `joined fallback in source union`,
  `joined source union`,
  `computed joined source union`,
  `projected fallback joined source union`,
  `wrapped joined source union`,
  `result union`,
  `result union with a raw operand`,
] as const
const coldJoinReceivers = [`Collection`, `Effect`] as const
type ColdJoinWindow = (typeof coldJoinWindows)[number]
type ColdJoinPlacement = (typeof coldJoinPlacements)[number]
type ColdJoinReceiver = (typeof coldJoinReceivers)[number]
type ColdJoinBoundaryHistory = {
  window: ColdJoinWindow
  placement: ColdJoinPlacement
  receiver: ColdJoinReceiver
  key: number
  rank: number
  descending: boolean
  computedOrder: boolean
  reverseEquality: boolean
}
type BoundaryCandidate = {
  id: number
  key: number
  rank: number
  fallbackKey?: number
}
const coldJoinBoundaries = coldJoinWindows.flatMap((window) =>
  coldJoinPlacements.flatMap((placement) =>
    coldJoinReceivers.map((receiver) => ({
      window,
      placement,
      receiver,
      state: `${window}/${placement}/${receiver}`,
    })),
  ),
)
const requiredColdJoinBoundary = new WeakMap<ColdJoinBoundaryHistory, string>()
function requireColdJoinBoundary(
  sample: ColdJoinBoundaryHistory,
  {
    window,
    placement,
    receiver,
  }: Pick<ColdJoinBoundaryHistory, `window` | `placement` | `receiver`>,
) {
  const construction = { ...sample, window, placement, receiver }
  requiredColdJoinBoundary.set(
    construction,
    `${window}/${placement}/${receiver}`,
  )
  return construction
}

function coldBoundaryCandidates(
  key: number,
  rank: number,
  descending: boolean,
): Array<BoundaryCandidate> {
  const direction = descending ? -1 : 1
  // The first ranked row can't join. Two rows share the wanted key, so an
  // offset applied after keyed acquisition will wrongly drop one of them.
  return [
    { id: 4, key: key + 2, rank: rank + 3 * direction, fallbackKey: key + 2 },
    { id: 2, key, rank: rank + direction, fallbackKey: key },
    { id: 1, key: key + 1, rank },
    { id: 3, key, rank: rank + 2 * direction, fallbackKey: key },
  ]
}

function coldBoundarySource(
  candidates: ReadonlyArray<BoundaryCandidate>,
  requests: Array<Array<number>>,
) {
  const installed = new Set<number>()
  return createCollection<BoundaryCandidate, number>({
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    autoIndex: `eager`,
    defaultIndexType: BTreeIndex,
    sync: {
      sync({ begin, write, commit, markReady }) {
        markReady()
        return {
          loadSubset({ where, orderBy, limit, offset, cursor }) {
            const rows = candidates.filter(
              (row) =>
                (!where || evaluateReferenceExpression(where, row) === true) &&
                (!cursor ||
                  evaluateReferenceExpression(cursor.whereFrom, row) === true ||
                  evaluateReferenceExpression(cursor.whereCurrent, row) ===
                    true),
            )
            const matching = rows.map(({ id }) => id).sort()
            for (const { expression, compareOptions } of [
              ...(orderBy ?? []),
            ].reverse()) {
              const rank = (row: BoundaryCandidate) =>
                Number(evaluateReferenceExpression(expression, row))
              const sign = compareOptions.direction === `desc` ? -1 : 1
              rows.sort((left, right) => sign * (rank(left) - rank(right)))
            }
            const start = cursor ? 0 : (offset ?? 0)
            const loaded = rows.slice(
              start,
              limit === undefined ? undefined : start + limit,
            )
            requests.push(matching)
            begin()
            for (const row of loaded) {
              if (installed.has(row.id)) continue
              installed.add(row.id)
              write({ type: `insert`, value: row })
            }
            return commit()
          },
          unloadSubset() {},
        }
      },
    },
  })
}

const coldJoinBoundaryLaw = `A cold join consumes a QueryRef after its authored window. A direct stored-field operand with an applicable index receives keyed acquisition. Keyed acquisition preserves the candidates for a source window and the matches of a computed join key with a fallback.`

oracleProperty({
  id: `cold-join.source-window-boundary`,
  law: {
    statement: coldJoinBoundaryLaw,
    authority: `The live-query guide's Compound Join Conditions and Ordering and Pagination, plus live/ARCHITECTURE.md's QueryRef identity, initial readiness, and Physical planning and work contracts.`,
    limits: `Four numeric cold candidate rows, one keyed eager anchor, and limit, offset, or findOne in stored-field or computed order at the start of a Collection or Effect. The QueryRef can be joined directly, below a projection, or over a source union, or used as the main side alone, below a projection, or in either union form. No replay, provider invalidation, or mutable window coverage.`,
  },
  owns: [
    `src/query/compiler/joins.ts#processJoins`,
    `src/query/compiler/joins.ts#getActiveSource`,
    `src/query/compiler/lazy-targets.ts#getLazyLoadTargets`,
    `src/query/compiler/lazy-targets.ts#hasResultWindow`,
    `src/query/compiler/lazy-targets.ts#getTargetsFromQueryRef`,
    `src/query/compiler/lazy-targets.ts#getTargetsFromExpression`,
    `src/query/compiler/lazy-targets.ts#containsUnionFrom`,
    `src/query/compiler/lazy-targets.ts#getTargetsFromPropRef`,
    `src/query/compiler/lazy-targets.ts#getTargetsFromSource`,
    `src/query/ir.ts#followRef`,
  ],
  histories: {
    arbitrary: fc
      .record({
        window: fc.constantFrom(...coldJoinWindows),
        placement: fc.constantFrom(...coldJoinPlacements),
        receiver: fc.constantFrom(...coldJoinReceivers),
        key: fc.integer({ min: -20, max: 20 }),
        rank: fc.integer({ min: -100, max: 100 }),
        descending: fc.boolean(),
        computedOrder: fc.boolean(),
        reverseEquality: fc.boolean(),
      })
      .map(
        (sample) => requireColdJoinBoundary(sample, sample),
        (sample) => sample as ColdJoinBoundaryHistory,
      ),
    runs: 20,
    fixedSeeds: [2326],
    states: coldJoinBoundaries.map(({ state }) => state),
    constructed: coldJoinBoundaries.flatMap((boundary) =>
      (boundary.window === `plain` ||
      boundary.placement === `joined source union` ||
      boundary.placement === `computed joined source union` ||
      boundary.placement === `projected fallback joined source union` ||
      boundary.placement === `wrapped joined source union`
        ? [false]
        : [false, true]
      ).map((computedOrder) => ({
        name: `${boundary.state}${computedOrder ? ` / computed order` : ``}`,
        enters: [boundary.state],
        build: (sample: ColdJoinBoundaryHistory) =>
          requireColdJoinBoundary({ ...sample, computedOrder }, boundary),
      })),
    ),
  },
  resolve(sample) {
    return {
      ...sample,
      candidates: coldBoundaryCandidates(
        sample.key,
        sample.rank,
        sample.descending,
      ),
      required:
        requiredColdJoinBoundary.get(sample) ??
        `${sample.window}/${sample.placement}/${sample.receiver}`,
    }
  },
  model({ candidates, key, rank, window, descending, placement }) {
    const resultUnion =
      placement === `result union` ||
      placement === `result union with a raw operand`
    const computedKey =
      placement === `computed key` ||
      placement === `computed source union` ||
      placement === `joined fallback in source union` ||
      placement === `computed joined source union` ||
      placement === `projected fallback joined source union`
    const alternate: BoundaryCandidate = {
      id: 10,
      key,
      rank: rank + (descending ? -4 : 4),
    }
    const relation =
      placement === `joined source union` ||
      placement === `computed joined source union` ||
      placement === `projected fallback joined source union` ||
      placement === `wrapped joined source union`
        ? [...candidates, alternate]
        : [...candidates]
    const ranked = relation.sort((left, right) =>
      descending ? right.rank - left.rank : left.rank - right.rank,
    )
    const selected =
      window === `offset`
        ? ranked.slice(1)
        : window === `plain`
          ? ranked
          : ranked.slice(0, 1)
    // A union of already-windowed branches introduces the alternate after the
    // candidate window. An outer window over the union considers both branches.
    if (
      placement === `source union` ||
      placement === `computed source union` ||
      placement === `joined fallback in source union` ||
      resultUnion
    )
      selected.push(alternate)
    const joined = selected
      .filter((row) => {
        const matches =
          (computedKey ? (row.fallbackKey ?? key) : row.key) === key
        return matches && (placement !== `join chain` || row.id === 2)
      })
      .map(({ id }) => id)
    return {
      ids:
        joined.length === 0
          ? [null]
          : joined.sort((left, right) => left - right),
      keyedCandidateIds:
        window === `plain` && !computedKey && !resultUnion
          ? candidates
              .filter((row) => row.key === key)
              .map(({ id }) => id)
              .sort()
          : undefined,
    }
  },
  async driver(
    {
      window,
      placement,
      receiver,
      candidates,
      key,
      rank,
      descending,
      computedOrder,
      reverseEquality,
    },
    observe,
  ) {
    const requests: Array<Array<number>> = []
    const source = coldBoundarySource(candidates, requests)
    const anchor = createControlledCollection(`cold-join-window-anchor`, [
      {
        id: 10,
        key,
        targetId: placement === `joined fallback in source union` ? 1 : 2,
        rank: rank + (descending ? -4 : 4),
      },
    ]).collection
    const author = (q: InitialQueryBuilder) => {
      const scoped = q.from({ candidate: source }).select(({ candidate }) => ({
        joinedId: candidate.id,
        joinKey: candidate.key,
        fallbackKey: candidate.fallbackKey,
      }))
      const byRank = scoped.orderBy(
        ({ candidate }) =>
          computedOrder ? add(candidate.rank, 0) : candidate.rank,
        descending ? `desc` : `asc`,
      )
      const operand: typeof scoped =
        window === `limit`
          ? byRank.limit(1)
          : window === `offset`
            ? byRank.offset(1)
            : window === `findOne`
              ? byRank.findOne()
              : scoped
      const compare = (left: RefLeaf<number>, right: RefLeaf<number | null>) =>
        reverseEquality ? eq(right, left) : eq(left, right)
      const compareComputed = (
        left: RefLeaf<number>,
        right: RefLeaf<number | undefined> | undefined,
      ) =>
        reverseEquality
          ? eq(coalesce(right, key), left)
          : eq(left, coalesce(right, key))
      if (placement === `join chain`) {
        const records = q.from({ candidate: source })
        const orderedRecords = records.orderBy(
          ({ candidate }) =>
            computedOrder ? add(candidate.rank, 0) : candidate.rank,
          descending ? `desc` : `asc`,
        )
        const firstOperand: typeof records =
          window === `limit`
            ? orderedRecords.limit(1)
            : window === `offset`
              ? orderedRecords.offset(1)
              : window === `findOne`
                ? orderedRecords.findOne()
                : records
        return q
          .from({ left: anchor })
          .leftJoin({ peer: firstOperand }, ({ left, peer }) =>
            compare(left.key, peer.key),
          )
          .rightJoin({ right: anchor }, ({ peer, right }) =>
            compare(right.targetId, peer.id),
          )
          .select(({ peer }) => ({ id: coalesce(peer.id, null) }))
      }
      if (
        placement === `joined source union` ||
        placement === `computed joined source union` ||
        placement === `projected fallback joined source union` ||
        placement === `wrapped joined source union`
      ) {
        const combined = q
          .unionAll({ candidate: source, alternate: anchor })
          .select(({ candidate, alternate }) => ({
            joinedId: coalesce(candidate.id, alternate.id),
            joinKey: coalesce(candidate.key, alternate.key),
            fallbackKey: coalesce(candidate.fallbackKey, alternate.key),
            fallback: key,
          }))
        const orderedUnion = combined.orderBy(
          ({ candidate, alternate }) =>
            coalesce(candidate.rank, alternate.rank),
          descending ? `desc` : `asc`,
        )
        const unionOperand: typeof combined =
          window === `limit`
            ? orderedUnion.limit(1)
            : window === `offset`
              ? orderedUnion.offset(1)
              : window === `findOne`
                ? orderedUnion.findOne()
                : combined
        if (placement === `wrapped joined source union`) {
          const wrapper = q
            .from({ inner: unionOperand })
            .select(({ inner }) => ({
              joinedId: inner.joinedId,
              joinKey: inner.joinKey,
            }))
          return q
            .from({ anchor })
            .leftJoin({ peer: wrapper }, ({ anchor: row, peer }) =>
              compare(row.key, peer.joinKey),
            )
            .select(({ peer }) => ({ id: coalesce(peer.joinedId, null) }))
        }
        return q
          .from({ anchor })
          .leftJoin({ peer: unionOperand }, ({ anchor: row, peer }) => {
            if (placement === `computed joined source union`)
              return compareComputed(row.key, peer.fallbackKey)
            if (placement === `projected fallback joined source union`) {
              const mixed = coalesce(peer.fallbackKey, peer.fallback)
              return reverseEquality ? eq(mixed, row.key) : eq(row.key, mixed)
            }
            return compare(row.key, peer.joinKey)
          })
          .select(({ peer }) => ({ id: coalesce(peer.joinedId, null) }))
      }
      if (
        placement === `result union` ||
        placement === `result union with a raw operand`
      ) {
        const alternate = q
          .from({ alternate: anchor })
          .select(({ alternate: row }) => ({
            joinedId: row.id,
            joinKey: row.key,
          }))
        return q
          .unionAll(operand, alternate)
          .rightJoin({ anchor }, ({ joinKey, anchor: row }) => {
            if (placement === `result union`) return compare(row.key, joinKey)
            // An explicit IR operand can name the same union input without
            // the wildcard proxy's nominal qualification.
            const field = new PropRef<number>([`joinKey`])
            return reverseEquality ? eq(field, row.key) : eq(row.key, field)
          })
          .select(({ joinedId, anchor: row }) => ({
            id: coalesce(joinedId, null),
            // A raw UNION ALL join reads its input joinKey even when the
            // final projection names an unrelated output joinKey.
            joinKey: row.key,
          }))
      }
      if (placement === `joined fallback in source union`)
        return q
          .unionAll({ candidate: operand, alternate: anchor })
          .leftJoin(
            { fallback: anchor },
            ({ candidate, alternate, fallback }) =>
              eq(coalesce(candidate.joinedId, alternate.id), fallback.targetId),
          )
          .rightJoin(
            { anchor },
            ({ candidate, alternate, fallback, anchor: row }) => {
              const keyExpression = coalesce(
                candidate.fallbackKey,
                alternate.key,
                fallback.key,
              )
              return reverseEquality
                ? eq(keyExpression, row.key)
                : eq(row.key, keyExpression)
            },
          )
          .select(({ candidate, alternate }) => ({
            id: coalesce(candidate.joinedId, alternate.id, null),
          }))
      if (placement === `source union` || placement === `computed source union`)
        return q
          .unionAll({ candidate: operand, alternate: anchor })
          .rightJoin({ anchor }, ({ candidate, alternate, anchor: row }) => {
            const keyExpression =
              placement === `computed source union`
                ? coalesce(candidate.fallbackKey, alternate.key, key)
                : coalesce(candidate.joinKey, alternate.key)
            return reverseEquality
              ? eq(keyExpression, row.key)
              : eq(row.key, keyExpression)
          })
          .select(({ candidate, alternate }) => ({
            id: coalesce(candidate.joinedId, alternate.id, null),
          }))
      if (placement === `main`)
        return q
          .from({ peer: operand })
          .rightJoin({ anchor }, ({ peer, anchor: row }) =>
            compare(row.key, peer.joinKey),
          )
          .select(({ peer }) => ({ id: coalesce(peer.joinedId, null) }))
      if (placement === `wrapped` || placement === `wrapped main`) {
        const projected = q.from({ inner: operand }).select(({ inner }) => ({
          joinedId: inner.joinedId,
          joinKey: inner.joinKey,
        }))
        if (placement === `wrapped main`)
          return q
            .from({ peer: projected })
            .rightJoin({ anchor }, ({ peer, anchor: row }) =>
              compare(row.key, peer.joinKey),
            )
            .select(({ peer }) => ({ id: coalesce(peer.joinedId, null) }))
        return q
          .from({ anchor })
          .leftJoin({ peer: projected }, ({ anchor: row, peer }) =>
            compare(row.key, peer.joinKey),
          )
          .select(({ peer }) => ({ id: coalesce(peer.joinedId, null) }))
      }
      if (window === `plain`)
        return q
          .from({ anchor })
          .leftJoin({ peer: source }, ({ anchor: row, peer }) =>
            placement === `computed key`
              ? compareComputed(row.key, peer.fallbackKey)
              : compare(row.key, peer.key),
          )
          .select(({ peer }) => ({ id: coalesce(peer.id, null) }))
      return q
        .from({ anchor })
        .leftJoin({ peer: operand }, ({ anchor: row, peer }) =>
          placement === `computed key`
            ? compareComputed(row.key, peer.fallbackKey)
            : compare(row.key, peer.joinKey),
        )
        .select(({ peer }) => ({ id: coalesce(peer.joinedId, null) }))
    }
    const build = () => createLiveQueryCollection(author)
    let live: ReturnType<typeof build> | undefined
    let effect: ReturnType<typeof createEffect> | undefined
    const effectRows = new Map<number | string, number | null>()
    let outcome: string | undefined
    await withOracleCleanup(async () => {
      const cold = source.size === 0
      try {
        if (receiver === `Collection`) {
          live = build()
          await live.preload()
        } else {
          effect = createEffect<{ id: number | null }>({
            query: author,
            onBatch(events) {
              for (const event of events) {
                if (event.type === `exit`) effectRows.delete(event.key)
                else effectRows.set(event.key, event.value.id)
              }
            },
            onSourceError(error) {
              outcome = error.message
            },
          })
          await flushPromises()
        }
      } catch (error) {
        outcome = error instanceof Error ? error.message : String(error)
      }
      const ids = live?.toArray.map(({ id }) => id) ?? [...effectRows.values()]
      observe(
        `cold join result`,
        outcome ?? ids.sort((left, right) => (left ?? -1) - (right ?? -1)),
      )
      observe(`provider candidates`, requests)
      if (cold && requests.length > 0)
        observe(`reach`, `${window}/${placement}/${receiver}`)
    }, [
      () => live?.cleanup(),
      () => effect?.dispose(),
      () => anchor.cleanup(),
      () => source.cleanup(),
    ])
  },
  check({ required }, trace, expected) {
    const at = (name: string) =>
      trace.find(({ checkpoint }) => checkpoint === name)?.value
    const acquisition = at(`provider candidates`) as
      Array<Array<number>> | undefined
    return (
      differs(
        `cold join result`,
        coldJoinBoundaryLaw,
        at(`cold join result`),
        expected.ids,
      ) ??
      (expected.keyedCandidateIds === undefined
        ? undefined
        : differs(
            `keyed acquisition`,
            coldJoinBoundaryLaw,
            acquisition?.[0],
            expected.keyedCandidateIds,
          )) ??
      differs(
        `cold source reach`,
        coldJoinBoundaryLaw,
        at(`reach`),
        required,
      ) ??
      pass
    )
  },
  calibrations: [
    {
      name: `rejects a captured provider call without cold source reach`,
      law: coldJoinBoundaryLaw,
      history: { constructed: `limit/joined/Collection` },
      corrupt: (trace) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    },
  ],
})

/** A lazy acquisition belongs to the set of still-matching active rows.
 * Retraction of one of two contributors keeps coverage. A nullish row has no
 * covering request, and the last retraction retires the existing coverage.
 * The provider can keep installed rows after release, so observe leases and
 * joined results separately.
 */
const joinDemandLaw = `Cold join demand covers every satisfiable active key, keeps that coverage while any row still needs it, and releases disjoint acquisitions.`
type JoinDemandHistory = {
  receiver: ColdJoinReceiver
  group: number
  absent: null | undefined
}
type JoinDemandLease = {
  options: LoadSubsetOptions
  groups: Array<number>
  releases: number
}
const requiredJoinDemand = new WeakMap<JoinDemandHistory, ColdJoinReceiver>()

function requireJoinDemand(
  sample: JoinDemandHistory,
  receiver: ColdJoinReceiver,
) {
  const result = { ...sample, receiver }
  requiredJoinDemand.set(result, receiver)
  return result
}

oracleProperty({
  id: `cold-join.demand-ownership`,
  law: {
    statement: joinDemandLaw,
    authority: `The live-query guide's Compound Join Conditions and live/ARCHITECTURE.md's Demand grouping and ownership, initial demand, and lazy-demand growth and contraction laws.`,
    limits: `Four active-source identities, including duplicate and nullish keys, an indexed cold source, batched writes, and synchronous applied receipts through Collection and Effect. The source retains cached rows when a lease is released.`,
  },
  owns: [`src/query/compiler/joins.ts#processJoins`],
  histories: {
    arbitrary: fc
      .record({
        receiver: fc.constantFrom(...coldJoinReceivers),
        group: fc.integer({ min: -40, max: 40 }),
        absent: fc.constantFrom(null, undefined),
      })
      .map(
        (sample) => requireJoinDemand(sample, sample.receiver),
        (sample) => sample as JoinDemandHistory,
      ),
    runs: 12,
    fixedSeeds: [2326],
    states: coldJoinReceivers,
    constructed: coldJoinReceivers.map((receiver) => ({
      name: receiver,
      enters: [receiver],
      build: (sample: JoinDemandHistory) => requireJoinDemand(sample, receiver),
    })),
  },
  resolve(sample) {
    const { receiver, group, absent } = sample
    const first = { id: 1, group }
    const duplicate = { id: 2, group }
    const missing = { id: 3, group: absent }
    const next = { id: 4, group: group + 1 }
    return {
      receiver,
      required: requiredJoinDemand.get(sample) ?? receiver,
      candidates: [group, group + 1].map((value, index) => ({
        id: 10 + index,
        group: value,
      })),
      frames: [
        [missing],
        [first, duplicate, missing],
        [duplicate, missing],
        [duplicate, missing, next],
        [missing, next],
        [missing],
        [first, missing],
        [],
      ],
    }
  },
  model({ candidates, frames }) {
    return frames.map((rows) => ({
      groups: new Set(
        rows.flatMap(({ group }) => (group == null ? [] : [group])),
      ),
      rows: rows.map(({ id, group }) => ({
        id,
        peer: candidates.find((row) => row.group === group)?.id ?? null,
      })),
    }))
  },
  async driver({ receiver, candidates, frames }, observe) {
    const active = createControlledCollection(`join-demand-active`, frames[0])
    const leases: Array<JoinDemandLease> = []
    const source = createCollection({
      getKey: (row: (typeof candidates)[number]) => row.id,
      syncMode: `on-demand`,
      autoIndex: `eager`,
      defaultIndexType: BTreeIndex,
      sync: {
        sync({ begin, write, commit, markReady }) {
          markReady()
          return {
            loadSubset(options) {
              const matched = candidates.filter(
                (row) =>
                  !options.where ||
                  evaluateReferenceExpression(options.where, row) === true,
              )
              leases.push({
                options,
                groups: matched.map(({ group }) => group),
                releases: 0,
              })
              begin()
              for (const value of matched)
                if (!source.has(value.id)) write({ type: `insert`, value })
              return commit()
            },
            unloadSubset(options) {
              const lease = leases.find((entry) => entry.options === options)
              if (!lease)
                throw new Error(
                  `Provider received an unknown join demand release`,
                )
              lease.releases++
            },
          }
        },
      },
    })
    const author = (q: InitialQueryBuilder) =>
      q
        .from({ active: active.collection })
        .leftJoin({ cold: source }, ({ active: row, cold }) =>
          eq(row.group, cold.group),
        )
        .select(({ active: row, cold }) => ({
          id: row.id,
          peer: coalesce(cold.id, null),
        }))
    const build = () => createLiveQueryCollection(author)
    let live: ReturnType<typeof build> | undefined
    let effect: ReturnType<typeof createEffect> | undefined
    const events = new Map<
      number | string,
      { id: number; peer: number | null }
    >()
    await withOracleCleanup(async () => {
      if (receiver === `Collection`) {
        live = build()
        await live.preload()
      } else {
        effect = createEffect<{ id: number; peer: number | null }>({
          query: author,
          onBatch(batch) {
            for (const event of batch) {
              if (event.type === `exit`) events.delete(event.key)
              else events.set(event.key, event.value)
            }
          },
        })
      }
      let before = frames[0]!
      for (const [index, frame] of frames.entries()) {
        if (index > 0) {
          const removing = before.filter(
            (row) => !frame.some(({ id }) => id === row.id),
          )
          const adding = frame.filter(
            (row) => !before.some(({ id }) => id === row.id),
          )
          active.writeBatch([
            ...removing.map((value) => ({ type: `delete` as const, value })),
            ...adding.map((value) => ({ type: `insert` as const, value })),
          ])
        }
        await flushPromises()
        const rows = live?.toArray ?? [...events.values()]
        observe(`settled/${index}`, {
          rows: rows
            .map(({ id, peer }) => ({ id, peer }))
            .sort((left, right) => left.id - right.id),
          leases: leases.map(({ groups, releases }) => ({ groups, releases })),
        })
        before = frame
      }
      if (leases.length > 0) observe(`reach`, receiver)
    }, [
      () => live?.cleanup(),
      () => effect?.dispose(),
      () => active.collection.cleanup(),
      () => source.cleanup(),
    ])
  },
  check({ required }, trace, expected) {
    for (const [index, wanted] of expected.entries()) {
      const checkpoint = `settled/${index}`
      const received = trace.find((entry) => entry.checkpoint === checkpoint)
        ?.value as
        | {
            rows: typeof wanted.rows
            leases: Array<Omit<JoinDemandLease, `options`>>
          }
        | undefined
      const rows = differs(
        checkpoint,
        joinDemandLaw,
        received?.rows,
        wanted.rows,
      )
      if (rows) return rows
      const active = received!.leases.filter(({ releases }) => releases === 0)
      const covers = [...wanted.groups].every((group) =>
        active.some(({ groups }) => groups.includes(group)),
      )
      const respectsOwnership =
        received!.leases.every(
          ({ groups, releases }) => groups.length > 0 && releases <= 1,
        ) &&
        active.every(({ groups }) =>
          groups.some((group) => wanted.groups.has(group)),
        )
      if (!covers || !respectsOwnership)
        return violation(
          checkpoint,
          `Provider leases disagreed with the active join keys.`,
          joinDemandLaw,
          { expected: [...wanted.groups], actual: received!.leases },
        )
    }
    return (
      differs(
        `demand history reach`,
        joinDemandLaw,
        trace.find(({ checkpoint }) => checkpoint === `reach`)?.value,
        required,
      ) ?? pass
    )
  },
})

/** Effect disposal retires every source, even if the first provider in a
 * source-union demand calls dispose while that demand is being delivered.
 * The second provider must never start work for the disposed Effect.
 */
const joinDemandDisposalLaw = `Disposing an Effect during one provider's lazy acquisition stops delivery to its remaining source targets.`
const disposedDuringUnionDemand = `disposed inside the first source-union demand`

oracleProperty({
  id: `cold-join.demand-disposal`,
  law: {
    statement: joinDemandDisposalLaw,
    authority: `Live-query ARCHITECTURE.md, Source cancellation and applied settlement, plus the Effect object's public dispose contract.`,
    limits: `Two cold source-union operands using a direct coalesced stored key. Disposal is reentrant through synchronous loadSubset after Effect construction. No independent transport or asynchronous cleanup claim.`,
  },
  owns: [`src/query/compiler/joins.ts#processJoins`],
  histories: {
    arbitrary: fc.record({
      group: fc.integer({ min: -40, max: 40 }),
      reverseEquality: fc.boolean(),
    }),
    runs: 10,
    fixedSeeds: [2326],
    states: [disposedDuringUnionDemand],
    constructed: [
      {
        name: disposedDuringUnionDemand,
        enters: [disposedDuringUnionDemand],
        build: (sample: { group: number; reverseEquality: boolean }) => ({
          ...sample,
        }),
      },
    ],
  },
  resolve: (sample) => ({ ...sample }),
  model: () => ({
    calls: 1,
    stopped: true,
    eventsAfterDisposal: 0,
    errors: [],
  }),
  async driver({ group, reverseEquality }, observe) {
    type Peer = { id: number; group: number }
    const active = createControlledCollection<Peer>(
      `join-demand-disposal-active`,
    )
    let effect: ReturnType<typeof createEffect> | undefined
    let calls = 0
    let stopped = false
    let eventsAfterDisposal = 0
    const errors: Array<string> = []
    function makePeer() {
      return createCollection<Peer, number>({
        getKey: (row) => row.id,
        syncMode: `on-demand`,
        autoIndex: `eager`,
        defaultIndexType: BTreeIndex,
        sync: {
          sync({ markReady }) {
            markReady()
            return {
              loadSubset() {
                calls++
                if (!effect)
                  throw new Error(`The Effect has not finished construction`)
                effect.dispose()
                stopped = true
                return true
              },
            }
          },
        },
      })
    }
    const first = makePeer()
    const second = makePeer()
    await withOracleCleanup(async () => {
      effect = createEffect({
        query: (q) =>
          q
            .unionAll({ first, second })
            .rightJoin(
              { active: active.collection },
              ({ first: left, second: right, active: row }) => {
                const unionKey = coalesce(left.group, right.group)
                return reverseEquality
                  ? eq(row.group, unionKey)
                  : eq(unionKey, row.group)
              },
            )
            .select(({ active: row }) => ({ id: row.id })),
        onBatch(batch) {
          if (stopped) eventsAfterDisposal += batch.length
        },
        onError(error) {
          errors.push(String(error))
        },
        onSourceError(error) {
          errors.push(error.message)
        },
      })
      await flushPromises()
      try {
        active.write(`insert`, { id: 1, group })
        await flushPromises()
        active.write(`insert`, { id: 2, group: group + 1 })
        await flushPromises()
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error))
      }
      observe(`Effect disposal`, {
        calls,
        stopped,
        eventsAfterDisposal,
        errors,
      })
      if (stopped) observe(`reach`, disposedDuringUnionDemand)
    }, [
      () => effect?.dispose(),
      () => active.collection.cleanup(),
      () => first.cleanup(),
      () => second.cleanup(),
    ])
  },
  check(_plan, trace, expected) {
    return (
      differs(
        `Effect disposal`,
        joinDemandDisposalLaw,
        trace.find(({ checkpoint }) => checkpoint === `Effect disposal`)?.value,
        expected,
      ) ??
      differs(
        `disposal reach`,
        joinDemandDisposalLaw,
        trace.find(({ checkpoint }) => checkpoint === `reach`)?.value,
        disposedDuringUnionDemand,
      ) ??
      pass
    )
  },
})

/** The compiler delivers one demand set for the currently supported groups.
 * Retired groups must not add iteration work to future demand delivery. The
 * driver counts demand records visited during a synchronous graph run. The
 * reference only counts active group names from the applied source rows.
 * A computed peer key has no stored-field demand plan. Its graph still joins
 * rows, but no keyed demand exists whose entries a later turn needs to visit.
 */
const retiredJoinDemandState = `many retired groups with one active group`
const noJoinDemandState = `join without a keyed-demand plan`
const joinDemandWorkPlans = [`stored key`, `computed key`] as const
const joinDemandWorkState = (plan: (typeof joinDemandWorkPlans)[number]) =>
  plan === `stored key` ? retiredJoinDemandState : noJoinDemandState
const retiredJoinDemandLaw = `Retired join groups add no demand keys or iteration over retained demand entries to a later graph step. A join without a keyed-demand plan visits no keyed-demand entries.`

type JoinWorkHistory = {
  base: number
  churn: number
  plan: (typeof joinDemandWorkPlans)[number]
}
const requiredJoinDemandWork = new WeakMap<JoinWorkHistory, string>()

oracleProperty({
  id: `cold-join.retired-demand-work`,
  law: {
    statement: retiredJoinDemandLaw,
    authority: `Live-query ARCHITECTURE.md, Physical planning and work, and Demand grouping and ownership. Only currently active demand parameters are kept.`,
    limits: `One LEFT join driven by its public compiler's D2 streams, with an indexed stored peer key or a computed peer key that admits no keyed-demand plan. Legal integer insertions and retractions vary the number of retired keys. The synchronous Map iteration counter recognizes the current demand records and makes no retained-heap, elapsed-time, or provider traffic claim.`,
  },
  owns: [`src/query/compiler/joins.ts#processJoins`],
  histories: {
    arbitrary: fc.record({
      base: fc.integer({ min: -100, max: 100 }),
      churn: fc.integer({ min: 3, max: 12 }),
      plan: fc.constantFrom(...joinDemandWorkPlans),
    }),
    runs: 12,
    fixedSeeds: [2326],
    states: [retiredJoinDemandState, noJoinDemandState],
    constructed: joinDemandWorkPlans.flatMap((plan) =>
      Array.from({ length: 5 }, (_, index) => ({
        name: `${joinDemandWorkState(plan)}/${index}`,
        enters: [joinDemandWorkState(plan)],
        build(sample: JoinWorkHistory) {
          const history = { ...sample, plan }
          requiredJoinDemandWork.set(history, joinDemandWorkState(plan))
          return history
        },
      })),
    ),
  },
  resolve: (sample) => ({
    ...sample,
    requiredState: requiredJoinDemandWork.get(sample),
    groups: Array.from(
      { length: sample.churn },
      (_, index) => sample.base + index + 1,
    ),
  }),
  model: ({ base, plan }) => ({
    wanted: plan === `stored key` ? [base] : [],
    plans: plan === `stored key` ? 1 : 0,
    maxDemandEntries: plan === `stored key` ? 1 : 0,
  }),
  async driver({ base, groups, plan }, observe) {
    type DemandRow = { id: number; group: number }
    const active =
      createControlledCollection<DemandRow>(`retired-join-active`).collection
    const peer = createControlledCollection<DemandRow>(
      `retired-join-peer`,
      [],
      { autoIndex: `eager` },
    ).collection
    await withOracleCleanup(() => {
      const graph = new D2()
      const input = graph.newInput<[number, DemandRow]>()
      const peerInput = graph.newInput<[number, DemandRow]>()
      const query = getQueryIR(
        new Query()
          .from({ active })
          .leftJoin({ peer }, ({ active: row, peer: other }) =>
            eq(
              row.group,
              plan === `stored key` ? other.group : add(other.group, 0),
            ),
          )
          .select(({ active: row }) => ({ id: row.id })),
      )
      const callbacks: Record<string, LazyCollectionCallbacks> = {}
      compileQuery(
        query,
        { active: input, peer: peerInput },
        { [active.id]: active, [peer.id]: peer },
        {},
        callbacks,
        new Set(),
        {},
        () => {},
      )
      const deliveries: Array<Array<unknown>> = []
      const plans = Object.values(callbacks).flatMap(
        (state) => state.plans ?? [],
      ).length
      for (const state of Object.values(callbacks))
        state.setDemand = (_plan, keys) => {
          deliveries.push([...keys])
        }
      graph.finalize()
      const push = (row: DemandRow, weight: number) => {
        input.sendData([[[row.id, row], weight]])
        graph.run()
      }
      push({ id: 1, group: base }, 1)
      for (const [index, group] of groups.entries()) {
        const retired = { id: index + 2, group }
        push(retired, 1)
        push(retired, -1)
      }
      const sentinel = { id: groups.length + 2, group: base }
      const keySpace = new Set([base, ...groups])
      const values = Map.prototype.values
      let seenDemandEntries = 0
      try {
        Map.prototype.values = function (this: Map<unknown, unknown>) {
          const records = values.call(this)
          for (const record of records)
            if (
              record &&
              typeof record === `object` &&
              `key` in record &&
              typeof record.key === `number` &&
              keySpace.has(record.key) &&
              `weight` in record &&
              typeof record.weight === `number`
            )
              seenDemandEntries++
          return values.call(this)
        }
        deliveries.length = 0
        push(sentinel, 1)
      } finally {
        Map.prototype.values = values
      }
      const delivered = deliveries.at(-1) ?? []
      observe(`registered demand plans`, plans)
      observe(`current demand`, delivered)
      observe(`demand entries visited`, seenDemandEntries)
      if (
        groups.length >= 3 &&
        (plan === `stored key` ? deliveries.length > 0 : plans === 0)
      )
        observe(`reach`, joinDemandWorkState(plan))
    }, [() => active.cleanup(), () => peer.cleanup()])
  },
  check({ plan, requiredState }, trace, expected) {
    const at = (name: string) =>
      trace.find(({ checkpoint }) => checkpoint === name)?.value
    const visitCount = at(`demand entries visited`)
    return (
      differs(
        `registered demand plans`,
        retiredJoinDemandLaw,
        at(`registered demand plans`),
        expected.plans,
      ) ??
      differs(
        `current demand`,
        retiredJoinDemandLaw,
        at(`current demand`),
        expected.wanted,
      ) ??
      (typeof visitCount !== `number` || visitCount > expected.maxDemandEntries
        ? violation(
            `demand entries visited`,
            `Retired groups grew the cost of a later demand.`,
            retiredJoinDemandLaw,
            { expected: expected.maxDemandEntries, actual: visitCount },
          )
        : undefined) ??
      differs(
        `retirement reach`,
        retiredJoinDemandLaw,
        at(`reach`),
        requiredState ?? joinDemandWorkState(plan),
      ) ??
      pass
    )
  },
  calibrations: [
    ...joinDemandWorkPlans.flatMap((plan) =>
      Array.from({ length: 5 }, (_, index) => ({
        name: `${joinDemandWorkState(plan)}/${index} rejects missing constructed reach`,
        law: retiredJoinDemandLaw,
        history: { constructed: `${joinDemandWorkState(plan)}/${index}` },
        corrupt: (
          trace: ReadonlyArray<{ checkpoint: string; value: unknown }>,
        ) => trace.filter(({ checkpoint }) => checkpoint !== `reach`),
      })),
    ),
    ...joinDemandWorkPlans.map((plan) => ({
      name: `${plan} rejects unrelated demand iteration`,
      law: retiredJoinDemandLaw,
      history: { constructed: `${joinDemandWorkState(plan)}/0` },
      corrupt: (trace: ReadonlyArray<{ checkpoint: string; value: unknown }>) =>
        trace.map((entry) =>
          entry.checkpoint === `demand entries visited`
            ? { ...entry, value: 2 }
            : entry,
        ),
    })),
  ],
})

/** An include's outer equality filters its source result. The source QueryRef
 * already carries its own window. The parent route can parameterize that
 * source, but cannot move the child equality across an authored window.
 */
const includeSourceWindowLaw = `An include correlates against the rows produced by its windowed source QueryRef.`
const includeWindows = [`limit`, `offset`, `findOne`] as const
type IncludeSourceWindowHistory = {
  window: (typeof includeWindows)[number]
  group: number
  start: number
  descending: boolean
}
const requiredIncludeSourceWindow = new WeakMap<
  IncludeSourceWindowHistory,
  (typeof includeWindows)[number]
>()
function requireIncludeSourceWindow(
  sample: IncludeSourceWindowHistory,
  window: (typeof includeWindows)[number],
) {
  const construction = { ...sample, window }
  requiredIncludeSourceWindow.set(construction, window)
  return construction
}

oracleProperty({
  id: `cold-join.include-source-window`,
  law: {
    statement: includeSourceWindowLaw,
    authority: `The live-query Guide's ordering and pagination and includes clauses, with live/ARCHITECTURE.md's QueryRef identity and parent-route ordering rules.`,
    limits: `One parent, four numeric cold rows, and one source QueryRef consumed by an inline toArray include. One computed order, checked after applied preload. Parent context affects only the enclosing equality.`,
  },
  owns: [`src/query/compiler/lazy-targets.ts#getLazyLoadTargets`],
  histories: {
    arbitrary: fc
      .record({
        window: fc.constantFrom(...includeWindows),
        group: fc.integer({ min: -40, max: 40 }),
        start: fc.integer({ min: -100, max: 100 }),
        descending: fc.boolean(),
      })
      .map(
        (sample) => requireIncludeSourceWindow(sample, sample.window),
        (sample) => sample as IncludeSourceWindowHistory,
      ),
    runs: 12,
    fixedSeeds: [2326],
    states: includeWindows,
    constructed: includeWindows.map((window) => ({
      name: window,
      enters: [window],
      build: (sample: IncludeSourceWindowHistory) =>
        requireIncludeSourceWindow(sample, window),
    })),
  },
  resolve: (sample) => ({
    ...sample,
    candidates: coldBoundaryCandidates(
      sample.group,
      sample.start,
      sample.descending,
    ),
    required: requiredIncludeSourceWindow.get(sample) ?? sample.window,
  }),
  model({ candidates, descending, window, group }) {
    const compare = (left: BoundaryCandidate, right: BoundaryCandidate) =>
      descending ? right.rank - left.rank : left.rank - right.rank
    const ranked = [...candidates].sort(compare)
    const visible = window === `offset` ? ranked.slice(1) : ranked.slice(0, 1)
    return visible
      .filter(({ key }) => key === group)
      .map(({ id }) => id)
      .sort((left, right) => left - right)
  },
  async driver({ candidates, descending, group, window }, observe) {
    const requests: Array<Array<number>> = []
    const source = coldBoundarySource(candidates, requests)
    const parent = createControlledCollection(`include-window-parent`, [
      { id: 1, group },
    ]).collection
    const build = () =>
      createLiveQueryCollection((q) =>
        q.from({ parent }).select(({ parent: row }) => {
          const ranked = q
            .from({ raw: source })
            .orderBy(({ raw }) => add(raw.rank, 0), descending ? `desc` : `asc`)
            .select(({ raw }) => ({ id: raw.id, group: raw.key }))
          // findOne at a source boundary exports one row. The outer include
          // remains an array, regardless of the inner QueryRef's singleton form.
          const operand: typeof ranked =
            window === `limit`
              ? ranked.limit(1)
              : window === `offset`
                ? ranked.offset(1)
                : ranked.findOne()
          return {
            id: row.id,
            children: toArray(
              q
                .from({ shown: operand })
                .where(({ shown }) => eq(shown.group, row.group))
                .select(({ shown }) => ({ id: shown.id })),
            ),
          }
        }),
      )
    let live: ReturnType<typeof build> | undefined
    await withOracleCleanup(async () => {
      const cold = source.size === 0
      try {
        live = build()
        await live.preload()
        observe(
          `included children`,
          live.toArray[0]?.children
            .map(({ id }) => id)
            .sort((left, right) => left - right),
        )
      } catch (error) {
        observe(
          `included children`,
          error instanceof Error ? error.message : String(error),
        )
      }
      if (cold && requests.length > 0) observe(`reach`, window)
    }, [() => live?.cleanup(), () => parent.cleanup(), () => source.cleanup()])
  },
  check({ required }, trace, expected) {
    return (
      differs(
        `included children`,
        includeSourceWindowLaw,
        trace.find(({ checkpoint }) => checkpoint === `included children`)
          ?.value,
        expected,
      ) ??
      differs(
        `cold included source`,
        includeSourceWindowLaw,
        trace.find(({ checkpoint }) => checkpoint === `reach`)?.value,
        required,
      ) ??
      pass
    )
  },
})

/**
 * Unequal installed sizes have an established physical-plan promise:
 * indexes.test.ts, "should use index of biggest collection when inner-joining
 * collections", reads the smaller side and looks up its keys on the larger.
 * This receiver makes that promise independent of a particular tie choice.
 *
 * The grammar warms either one row on the larger backend or both complete
 * source Collections through lawful peer live queries. Installed sizes are
 * then strictly unequal. Both skew directions use an applicable key index.
 * Adding backend rows that can never match must not grow the larger side's
 * requested candidate set or local examined/delivered rows. This is a partial
 * cached-size planning law, not a guarantee of globally optimal transfer from
 * partial cardinalities, correlated pushdown, tie direction, or wire bytes.
 * Swapping the larger role rejects fixed-side choices; the two warmups
 * distinguish uninstalled from resident fillers. Population two and growth
 * one supply the smallest unequal case. Equal installed sizes are excluded.
 */
type InnerSizeHistory = {
  larger: `main` | `joined`
  warm: `one peer` | `complete peers`
  population: number
  extra: number
  base: number
  gap: number
}
const innerSizeCells = ([`main`, `joined`] as const).flatMap((larger) =>
  ([`one peer`, `complete peers`] as const).map((warm) => ({ larger, warm })),
)
const innerSizeState = ({
  larger,
  warm,
}: Pick<InnerSizeHistory, `larger` | `warm`>) =>
  `${larger} has larger installed size after ${warm}`
const innerSizeWarmSignature = (
  { warm }: Pick<InnerSizeHistory, `warm`>,
  population: number,
) => ({
  larger: warm === `one peer` ? 1 : population,
  smaller: warm === `one peer` ? 0 : 1,
})
const requiredInnerSize = new WeakMap<InnerSizeHistory, string>()
const innerSizeLaw = `An indexed inner join with unequal installed source sizes reads the smaller input and requests only its matching keys from the larger input; unrelated larger-side rows do not increase that local work.`
type InnerSizeSample = {
  rows: Array<{ main: number; joined: number }>
  largerCandidates: Array<Array<number>>
  work: { examined: number; delivered: number; prefiltered: number }
  meter: boolean
  before: { larger: number; smaller: number }
  acquired: boolean
}

oracleProperty({
  id: `cold-join.unequal-inner-input-work`,
  law: {
    statement: innerSizeLaw,
    authority: `Established indexed inner-join planning contract in tests/query/indexes.test.ts: should use index of biggest collection when inner-joining collections. The guide's first-equality candidate loading uses the stored equality key.`,
    limits: `Two on-demand sources, numeric stored equality keys with explicit BTree indexes, strictly unequal installed sizes, either skew direction, one matching pair and unmatched larger-side fillers; base population 2–64, growth 1–64, positive numeric IDs and key gaps 1–4. Peer warmups finish before measurement. Measures requested candidate cardinality and local examined/delivered rows, not backend scans, wire bytes, elapsed latency, ties, globally optimal choices from partial cardinalities, or correlated pushdown.`,
  },
  owns: [`src/query/compiler/joins.ts#processJoins`],
  histories: {
    arbitrary: fc.record({
      larger: fc.constantFrom(`main` as const, `joined` as const),
      warm: fc.constantFrom(`one peer` as const, `complete peers` as const),
      population: fc.integer({ min: 2, max: 64 }),
      extra: fc.integer({ min: 1, max: 64 }),
      base: fc.integer({ min: 1, max: 100 }),
      gap: fc.integer({ min: 1, max: 4 }),
    }),
    runs: 12,
    fixedSeeds: [2326],
    states: innerSizeCells.map(innerSizeState),
    constructed: innerSizeCells.flatMap((cell) =>
      Array.from({ length: 5 }, (_, index) => ({
        name: `${innerSizeState(cell)}/${index}`,
        enters: [innerSizeState(cell)],
        build(sample: InnerSizeHistory) {
          const history = { ...sample, ...cell }
          requiredInnerSize.set(history, innerSizeState(cell))
          return history
        },
      })),
    ),
  },
  resolve(history) {
    return { ...history, requiredState: requiredInnerSize.get(history) }
  },
  model(history) {
    const { base } = history
    // Only the first key occurs on both sides. The rest of the larger source
    // cannot contribute to the result or its candidate demands.
    const main = [{ id: base, key: base }]
    const joined = [{ id: base + 1000, key: base }]
    return {
      rows: main.flatMap((left) =>
        joined
          .filter((right) => left.key === right.key)
          .map((right) => ({
            main: left.id,
            joined: right.id,
          })),
      ),
      mainCandidates: [base],
      joinedCandidates: [base + 1000],
      signatures: [
        innerSizeWarmSignature(history, history.population),
        innerSizeWarmSignature(history, history.population + history.extra),
      ],
    }
  },
  async driver(history, observe) {
    const run = async (population: number): Promise<InnerSizeSample> => {
      const rows = (firstId: number, large: boolean) =>
        Array.from({ length: large ? population : 1 }, (_, index) => ({
          id: firstId + index,
          key: history.base + index * history.gap,
        }))
      const mainRows = rows(history.base, history.larger === `main`)
      const joinedRows = rows(history.base + 1000, history.larger === `joined`)
      const main = createScopedSource(`inner-size-main`, mainRows, `onDemand`)
      const joined = createScopedSource(
        `inner-size-joined`,
        joinedRows,
        `onDemand`,
      )
      main.collection.createIndex((row) => row.key, { indexType: BTreeIndex })
      joined.collection.createIndex((row) => row.key, { indexType: BTreeIndex })
      const larger = history.larger === `main` ? main : joined
      const smaller = history.larger === `main` ? joined : main
      const largerRows = history.larger === `main` ? mainRows : joinedRows
      let largerPeer: { cleanup: () => Promise<void> } | undefined
      let smallerPeer: { cleanup: () => Promise<void> } | undefined
      let live:
        | {
            cleanup: () => Promise<void>
            toArray: Array<{ main: number; joined: number }>
          }
        | undefined
      return withOracleCleanup(async () => {
        const peer = createLiveQueryCollection((q) => {
          const from = q.from({ row: larger.collection })
          return history.warm === `one peer`
            ? from.where(({ row }) => eq(row.id, largerRows[0]!.id))
            : from
        })
        largerPeer = peer
        await peer.preload()
        if (history.warm === `complete peers`) {
          const peer = createLiveQueryCollection((q) =>
            q.from({ row: smaller.collection }),
          )
          smallerPeer = peer
          await peer.preload()
        }
        const before = {
          larger: larger.collection.size,
          smaller: smaller.collection.size,
        }
        main.requests.length = 0
        joined.requests.length = 0
        // Stored-prefilter iteration bypasses public entries()/get(). Count
        // each evaluated stored row as well, then calibrate that meter against
        // an explicit complete traversal before the measured query starts.
        const state = larger.collection._state
        const entriesPassing = state.entriesPassing.bind(state)
        let prefiltered = 0
        state.entriesPassing = function* (predicate) {
          yield* entriesPassing((row) => {
            prefiltered++
            return predicate(row)
          })
        }
        for (const entry of state.entriesPassing(() => true)) void entry
        const meter = prefiltered === before.larger
        prefiltered = 0
        const work = countSourceWork(larger.collection)
        const query = createLiveQueryCollection((q) =>
          q
            .from({ main: main.collection })
            .innerJoin({ joined: joined.collection }, ({ main, joined }) =>
              eq(main.key, joined.key),
            )
            .select(({ main, joined }) => ({
              main: main.id,
              joined: joined.id,
            })),
        )
        live = query
        await query.preload()
        // Interpret the adapter's actual predicates independently of the
        // planner. These are candidate scopes, even for already installed rows.
        const candidates = larger.requests.map((serialized) => {
          const predicate = JSON.parse(serialized) as BasicExpression | null
          return largerRows
            .filter(
              (row) =>
                predicate === null ||
                evaluateReferenceExpression(predicate, row) === true,
            )
            .map(({ id }) => id)
        })
        return {
          rows: query.toArray.map(({ main, joined }) => ({ main, joined })),
          largerCandidates: candidates,
          work: { ...work(), prefiltered },
          meter,
          before,
          acquired: main.requests.length > 0 && joined.requests.length > 0,
        }
      }, [
        () => live?.cleanup(),
        () => largerPeer?.cleanup(),
        () => smallerPeer?.cleanup(),
        () => main.collection.cleanup(),
        () => joined.collection.cleanup(),
      ])
    }
    const samples = [
      await run(history.population),
      await run(history.population + history.extra),
    ]
    observe(`unequal input samples`, samples)
    if (
      samples.every(
        ({ before, acquired, meter }, index) =>
          isDeepStrictEqual(
            before,
            innerSizeWarmSignature(
              history,
              history.population + (index === 0 ? 0 : history.extra),
            ),
          ) &&
          acquired &&
          meter,
      )
    )
      observe(`reach`, innerSizeState(history))
  },
  check(history, trace, expected) {
    const samples = trace.find(
      ({ checkpoint }) => checkpoint === `unequal input samples`,
    )?.value as Array<InnerSizeSample> | undefined
    if (samples?.length !== 2)
      return violation(
        `unequal input samples`,
        `The paired source observations are absent.`,
        innerSizeLaw,
      )
    for (const [index, sample] of samples.entries()) {
      const signatureMismatch = differs(
        `peer warm signature`,
        innerSizeLaw,
        sample.before,
        expected.signatures[index],
      )
      if (signatureMismatch) return signatureMismatch
      if (!sample.meter)
        return violation(
          `stored row meter`,
          `The stored-prefilter traversal did not count every installed row.`,
          innerSizeLaw,
        )
      const rowMismatch = differs(
        `joined rows`,
        innerSizeLaw,
        sample.rows,
        expected.rows,
      )
      if (rowMismatch) return rowMismatch
      const allowed =
        history.larger === `main`
          ? expected.mainCandidates
          : expected.joinedCandidates
      if (
        sample.largerCandidates.some((request) =>
          request.some((key) => !allowed.includes(key)),
        )
      )
        return violation(
          `larger source candidates`,
          `An unequal-size inner join acquired an unrelated larger-side key.`,
          innerSizeLaw,
        )
    }
    return (
      differs(
        `larger local work`,
        innerSizeLaw,
        samples[1]!.work,
        samples[0]!.work,
      ) ??
      differs(
        `unequal input reach`,
        innerSizeLaw,
        trace.find(({ checkpoint }) => checkpoint === `reach`)?.value,
        history.requiredState ?? innerSizeState(history),
      ) ??
      pass
    )
  },
  calibrations: [
    ...innerSizeCells.flatMap((cell) =>
      Array.from({ length: 5 }, (_, index) => ({
        name: `${innerSizeState(cell)}/${index} rejects missing generated reach`,
        law: innerSizeLaw,
        history: { constructed: `${innerSizeState(cell)}/${index}` },
        corrupt: (
          trace: ReadonlyArray<{ checkpoint: string; value: unknown }>,
        ) => trace.filter(({ checkpoint }) => checkpoint !== `reach`),
      })),
    ),
    ...innerSizeCells.map((cell) => ({
      name: `${innerSizeState(cell)} rejects an incomplete peer warm signature`,
      law: innerSizeLaw,
      history: { constructed: `${innerSizeState(cell)}/0` },
      corrupt: (trace: ReadonlyArray<{ checkpoint: string; value: unknown }>) =>
        trace.map((entry) => {
          if (entry.checkpoint !== `unequal input samples`) return entry
          const samples = entry.value as Array<InnerSizeSample>
          return {
            ...entry,
            value: samples.map((sample) => ({
              ...sample,
              before: {
                ...sample.before,
                smaller: cell.warm === `one peer` ? 1 : 0,
              },
            })),
          }
        }),
    })),
    ...innerSizeCells.map((cell) => ({
      name: `${innerSizeState(cell)} rejects unrelated local work`,
      law: innerSizeLaw,
      history: { constructed: `${innerSizeState(cell)}/0` },
      corrupt: (trace: ReadonlyArray<{ checkpoint: string; value: unknown }>) =>
        trace.map((entry) => {
          if (entry.checkpoint !== `unequal input samples`) return entry
          const samples = entry.value as Array<InnerSizeSample>
          return {
            ...entry,
            value: samples.map((sample, index) =>
              index === 0
                ? sample
                : {
                    ...sample,
                    work: {
                      ...sample.work,
                      examined: sample.work.examined + 1,
                    },
                  },
            ),
          }
        }),
    })),
  ],
})
