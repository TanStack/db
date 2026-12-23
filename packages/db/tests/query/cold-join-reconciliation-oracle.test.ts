/**
 * # Does a cold join reconcile to independent relational truth?
 *
 * This oracle owns the promise that a live join over a cold on-demand child
 * source equals a fresh relational join, checked on the live-query
 * Collection's rows and change events after acquisition and after each child
 * change. It owns `createCollection`, `createLiveQueryCollection` and
 * `src/indexes/btree-index.ts`.
 *
 * ```ts
 * createLiveQueryCollection((q) => q.from({ parent }).innerJoin({ child }, ({ parent, child }) => eq(child.parentId, parent.id))) // → acquires the cold child source, then shows the complete join
 * sync.write({ type: 'delete', value: child }); sync.commit() // → the rows of a fresh relational join; the same after a restore or a route move
 * q.from({ left }).innerJoin({ right }, ({ left, right }) => eq(left.value, right.value)) // → the rows that the predicate eq over the same values selects, on scan and index paths
 * q.from({ left }).join({ right }, ({ left, right }) => and(eq(left.a, right.a), eq(left.b, right.b))) // → a match only where every component equality is TRUE
 * ```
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
import { isDeepStrictEqual } from 'node:util'
import fc from 'fast-check'
import { Temporal } from 'temporal-polyfill'
import { describe, expect } from 'vitest'
import { createCollection } from '../../src/collection/index.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { and, createLiveQueryCollection, eq } from '../../src/query/index.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
  rejectAt,
} from '../oracle-assertion-adapter.js'
import { oracleProperty } from '../oracle-config.js'
import { runTrace } from '../trace-runner.js'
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
import type { Collection } from '../../src/collection/index.js'
import type {
  ChangeMessage,
  LoadSubsetOptions,
  SyncConfig,
} from '../../src/types.js'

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
