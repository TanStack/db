/**
 * # Does a reversed index read in its query's order, in bounded work?
 *
 * This oracle owns `ReverseIndex`'s promise to an ordered query that reads an
 * index in the opposite direction, checked on the keys each read returns and
 * the filter calls it makes. It owns `src/indexes/reverse-index.ts`.
 *
 * ```ts
 * reader.takeFromStart(n, filter)  // → the first n accepted keys in the query's order, nullish values at its null end
 * reader.take(n, from, filter)     // → the first n accepted keys whose value comes strictly after from
 *                                  // → filter calls on non-null keys only up to the n-th accepted key
 * new ReverseIndex(index)          // → the original index's plain reversed walk, as earlier releases read it
 * reader.lookup(operation, value)  // → the keys satisfying the query-order predicate, when supports(operation) is true
 * ```
 *
 * A query whose direction is opposite to an index's reads that index through
 * `ReverseIndex`. The factory matches the index's physical null placement to
 * the query's requested placement, so reversal alone would move nullish values
 * to the wrong end. The exported constructor also accepts an explicit requested
 * null placement independently of the physical index. Its documented boolean
 * chooses the read's null end; the model keeps those two options distinct.
 *
 * Two laws hold for every read:
 *
 * - **Order:** `takeFromStart(n)` returns the first `n` accepted keys in the
 *   query's order, and `take(n, from)` returns the first `n` accepted keys
 *   whose value comes strictly after `from` in that order. The null and
 *   `undefined` values form one group at the query's null end. A cursor at
 *   `null` is past that group. Inside a group of equal values, the reader
 *   returns nullish keys in ascending key order and non-null keys in
 *   descending key order (the reversed index walk). Callers that need a
 *   different tie order resolve ties with their own boundary request.
 * - **Work:** a read calls the filter on non-null keys only up to its `n`-th
 *   accepted key in that order. It may call the filter once on each nullish
 *   key, because the reader gathers the whole nullish group on each read.
 *   Large nullish groups are rare in ordered windows, so the reader keeps
 *   that cost for simpler code; it is not bounded by `n`.
 *
 * The model is a plain array of `[key, value]` pairs, sorted here by the order
 * above. It shares no code with the index. The grammar crosses the index's
 * direction and null placement, values `null`, `undefined` and 0..4, read
 * sizes 0..6, cursors at every value and at `null`, and a filter that rejects
 * a generated key subset. A fixed witness checks the work law at 5,000
 * nullish keys. A separate generated grammar supplies the constructor's null
 * placement explicitly and independently. It retains the original grammar's
 * stream and checks the same order and filter-work laws at the same cut.
 * Additive receiving histories call the real index factory and omit the
 * optional filter. Absence accepts every key. Both reuse this array model;
 * they do not replace or resample either original stream. A legal read must
 * return its keys, so a throw from that call violates Order. Fixture setup
 * and cleanup failures remain separate from that observation.
 *
 * A further capability grammar restricts the underlying index to an authored
 * set of range operations. A reversed reader may conservatively refuse an operation; an advertised
 * true answer must be safe, and a legal direct lookup must return the keys
 * satisfying the query-order predicate. This
 * independent arithmetic relation judges supports/lookup directly, without
 * assigning product meaning to a fixture's count of indexes.
 * Its added table companion varies the physical capability implementation,
 * which is a fixture input rather than production state. Both implementations
 * return a boolean for every documented IndexOperation. Membership also returns
 * false for an out-of-domain value; an exhaustive Record does not manufacture
 * that refusal. The shared public-return judgment must remain valid for both.
 *
 * Two further laws bound what the reader may assume:
 *
 * - **Legacy reversal:** `new ReverseIndex(index)` without a null placement
 *   is the reader `@tanstack/db` exported before query-aware placement. It
 *   reads the original index's reversed walk unchanged, so its nullish group
 *   sits wherever plain reversal puts it, for BTree and Basic indexes and for
 *   either null placement of the original. The fixed keys below are the
 *   results of the earlier release.
 * - **Capability:** ordered-query admission requires only range operations
 *   (`supports('gt')`). The reader may use the `equalityLookup` every index
 *   implements, but not an `eq` lookup the index does not advertise. A public
 *   witness orders a collection through an index that advertises only range
 *   operations.
 */
import { fc } from '@fast-check/vitest'
import { createCollection } from '../src/collection/index.js'
import { BTreeIndex } from '../src/indexes/btree-index.js'
import { ReverseIndex } from '../src/indexes/reverse-index.js'
import { PropRef } from '../src/query/ir.js'
import { findIndexForField } from '../src/utils/index-optimization.js'
import { differs, oracleProperty, pass, violation } from './oracle-config.js'
import { withOracleCleanup } from './oracle-cleanup.js'
import type {
  IndexOperation,
  IndexReader,
  RangeOperation,
} from '../src/indexes/base-index.js'
import type {
  ConstructedHistory,
  Observation,
  Verdict,
} from './oracle-config.js'

type Value = number | null | undefined
type Entry = [key: number, value: Value]
type Options = { direction: `asc` | `desc`; nulls: `first` | `last` }

function makeReader(
  entries: ReadonlyArray<Entry>,
  options: Options,
  requestedNulls: Options[`nulls`],
) {
  const index = new BTreeIndex<number>(1, new PropRef([`value`]), undefined, {
    compareOptions: { ...options, stringSort: `locale` },
  })
  for (const [key, value] of entries) index.add(key, { value })
  // Physical direction reverses; the public argument chooses the null end.
  return new ReverseIndex(index, requestedNulls === `first`)
}

/** Reverse the physical non-null direction and use the requested null end. */
function modelOrder(
  entries: ReadonlyArray<Entry>,
  options: Options,
): Array<Entry> {
  const queryDirection = options.direction === `asc` ? -1 : 1
  const nullish = entries
    .filter(([, value]) => value == null)
    .sort(([left], [right]) => left - right)
  const values = entries
    .filter(([, value]) => value != null)
    .sort(
      ([leftKey, left], [rightKey, right]) =>
        queryDirection * ((left as number) - (right as number)) ||
        rightKey - leftKey,
    )
  return options.nulls === `first`
    ? [...nullish, ...values]
    : [...values, ...nullish]
}

function after(order: Array<Entry>, from: Value, options: Options) {
  const queryDirection = options.direction === `asc` ? -1 : 1
  if (from == null) {
    return options.nulls === `first`
      ? order.filter(([, value]) => value != null)
      : []
  }
  return order.filter(([, value]) =>
    value == null
      ? options.nulls === `last`
      : queryDirection * (value - from) > 0,
  )
}

/** Expected keys and the most non-null filter calls the work law allows. */
function expectedRead(stream: Array<Entry>, n: number, rejected: Set<number>) {
  const keys: Array<number> = []
  let calls = 0
  for (const [key, value] of stream) {
    if (keys.length >= n) break
    if (value != null) calls++
    if (!rejected.has(key)) keys.push(key)
  }
  return { keys, calls }
}

type ReadCase = {
  options: Options
  requestedNulls?: Options[`nulls`]
  readerPath?: `manual` | `factory`
  filterMode?: `present` | `absent`
  entries: Array<Entry>
  n: number
  cursor: { from: Value } | undefined
  rejected: Array<number>
}

// Construction requirements are test-only provenance, not index state.
// A literal `build` result is read-only (ReadonlyHistory), so the key is too.
const constructionRequirements = new WeakMap<object, ReadonlyArray<string>>()

// The pinned framework checks only seeded construction identities. Associate
// every generated and shrunk output with its obligation as well. Fresh objects
// keep builders distinct without changing the legal read grammar.
function requireConstructionReach<History extends object>(
  constructions: ReadonlyArray<ConstructedHistory<History>>,
): ReadonlyArray<ConstructedHistory<History>> {
  return constructions.map((construction) => ({
    ...construction,
    build: (history: History) => {
      const built = { ...construction.build(history) }
      constructionRequirements.set(built, [...construction.enters])
      return built
    },
  }))
}

// The model predicts the query stream and bounds only the work the contract
// promises. The shared check also enforces each construction's entry claims
// against the driver's observations, including fresh generated constructions.
function modelRead(history: ReadCase) {
  const { options, entries, n, cursor, rejected } = history
  // Histories without an explicit request retain the original manual path.
  // The public constructor's requested null end changes no non-null ordering.
  const queryOptions = {
    ...options,
    nulls: history.requestedNulls ?? options.nulls,
  }
  const order = modelOrder(entries, queryOptions)
  const stream = cursor ? after(order, cursor.from, queryOptions) : order
  return {
    ...expectedRead(
      stream,
      n,
      new Set(history.filterMode === `absent` ? [] : rejected),
    ),
    queryOptions,
    requiredStates: constructionRequirements.get(history) ?? [],
  }
}

type ReadObservation = {
  physicalOptions: Options
  requestedNulls: Options[`nulls`]
  keys: Array<number>
  calls: number
  mostNullishCalls: number
}

// Both receiving paths use the same read-return recorder and array judgment.
// Index construction, row installation and factory selection are setup. Only
// the public read call is caught below; setup errors keep their original kind.
function driveRead(
  history: ReadCase,
  observe: (checkpoint: string, value: unknown) => void,
): void | Promise<void> {
  if (history.readerPath === `factory`)
    return driveFactoryRead(history, observe)
  const requestedNulls = history.requestedNulls ?? history.options.nulls
  const reader = makeReader(history.entries, history.options, requestedNulls)
  recordRead(history, reader, observe)
}

async function driveFactoryRead(
  history: ReadCase,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const source = createCollection<{ id: number; value: Value }, number>({
    getKey: (row) => row.id,
    autoIndex: `off`,
    startSync: true,
    gcTime: 0,
    sync: {
      sync: ({ begin, write, commit, markReady }) => {
        begin()
        for (const [id, value] of history.entries)
          write({ type: `insert`, value: { id, value } })
        commit()
        markReady()
      },
    },
  })
  await withOracleCleanup(async () => {
    await source.stateWhenReady()
    source.createIndex((row) => row.value, {
      indexType: BTreeIndex,
      options: { compareOptions: { ...history.options, stringSort: `locale` } },
    })
    const reader = findIndexForField(source, [`value`], {
      ...history.options,
      direction: history.options.direction === `asc` ? `desc` : `asc`,
      stringSort: `locale`,
    })
    if (!(reader instanceof ReverseIndex))
      throw new Error(`The factory did not select the authored reverse reader`)
    recordRead(history, reader, observe)
  }, [() => source.cleanup()])
}

function recordRead(
  history: ReadCase,
  reader: IndexReader<number>,
  observe: (checkpoint: string, value: unknown) => void,
): void {
  const { options, entries, n, cursor, rejected } = history
  const requestedNulls = history.requestedNulls ?? options.nulls
  const rejectedKeys = new Set(rejected)
  const nullishKeys = new Set(
    entries.filter(([, value]) => value == null).map(([key]) => key),
  )
  let calls = 0
  let rejectedCalls = 0
  const nullishCalls = new Map<number, number>()
  const filter = (key: number) => {
    if (nullishKeys.has(key)) {
      nullishCalls.set(key, (nullishCalls.get(key) ?? 0) + 1)
    } else {
      calls++
    }
    if (rejectedKeys.has(key)) rejectedCalls++
    return !rejectedKeys.has(key)
  }
  const actualFilter = history.filterMode === `absent` ? undefined : filter
  let outcome: { keys: Array<number> } | { error: unknown }
  try {
    outcome = {
      keys: cursor
        ? actualFilter
          ? reader.take(n, cursor.from, actualFilter)
          : reader.take(n, cursor.from)
        : actualFilter
          ? reader.takeFromStart(n, actualFilter)
          : reader.takeFromStart(n),
    }
  } catch (error) {
    outcome = { error }
  }
  // Recorder and snapshot errors are outside the read-call catch.
  if (`error` in outcome) {
    const error = outcome.error
    observe(`read failed`, {
      error,
      description:
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error),
    })
  } else {
    const { keys } = outcome
    observe(`read returned`, {
      physicalOptions: { ...options },
      requestedNulls,
      // Retain the read-return snapshot before the factory Collection cleans up.
      keys: Array.isArray(keys) ? [...keys] : keys,
      calls,
      mostNullishCalls: Math.max(0, ...nullishCalls.values()),
    } satisfies ReadObservation)
  }
  if (history.readerPath !== undefined) {
    const path = history.readerPath
    const mode = actualFilter === undefined ? `absent` : `present`
    observe(`reach`, `${path} reader with ${mode} filter`)
    if (path === `factory`) {
      observe(
        `reach`,
        `factory ${options.direction} index, nulls ${options.nulls}`,
      )
      if (cursor?.from != null && cursor.from !== 0 && n > 0)
        observe(`reach`, `factory numeric continuation`)
    }
  }
  observe(`reach`, `${options.direction} index, nulls ${options.nulls}`)
  observe(`reach`, cursor ? `cursor read` : `start read`)
  if (cursor && cursor.from == null) {
    observe(`reach`, `nullish cursor`)
    if (requestedNulls === `first` && n > 0)
      observe(`reach`, `nullish cursor before values`)
  }
  if (cursor && cursor.from != null) observe(`reach`, `numeric cursor`)
  if (n === 0) observe(`reach`, `zero read`)
  if (rejectedCalls > 0) observe(`reach`, `filter rejection`)
  if (
    entries.some(([, value]) => value == null) &&
    entries.some(([, value]) => value != null)
  )
    observe(`reach`, `mixed value groups`)
  // These states describe public constructor inputs that the factory does not
  // produce. Enter them after the real read, using its actual filter visits.
  if (
    history.requestedNulls !== undefined &&
    history.requestedNulls !== options.nulls
  ) {
    const path: ExplicitReadPath =
      n === 0
        ? `zero read`
        : cursor
          ? cursor.from === null
            ? `null cursor`
            : cursor.from === undefined
              ? `undefined cursor`
              : `numeric cursor`
          : rejectedCalls > 0 && hasNonNullTie(entries)
            ? `rejected ties`
            : `start read`
    observe(`reach`, explicitPlacementState(options, requestedNulls, path))
  }
}

// The same named judgment serves generated histories and the large fixed
// replays. Preserve each upper bound separately from exact row order.
function checkRead(
  _history: ReadCase,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof modelRead>,
): Verdict {
  for (const { checkpoint, value } of trace) {
    if (checkpoint === `read failed`)
      return violation(
        checkpoint,
        `A legal read threw: ${(value as { description: string }).description}`,
        `order`,
      )
    if (checkpoint !== `read returned`) continue
    const actual = value as ReadObservation
    const result =
      differs(
        checkpoint,
        `read configuration`,
        actual.requestedNulls,
        expected.queryOptions.nulls,
      ) ??
      differs(checkpoint, `order`, actual.keys, expected.keys) ??
      differs(
        checkpoint,
        `non-null work`,
        actual.calls <= expected.calls,
        true,
        `${actual.calls} non-null filter calls exceed ${expected.calls}`,
      ) ??
      differs(
        checkpoint,
        `nullish work`,
        actual.mostNullishCalls <= 1,
        true,
        `${actual.mostNullishCalls} filter calls on one nullish key exceed 1`,
      ) ??
      pass
    if (result.kind === `violation`) return result
    const reached = new Set(
      trace
        .filter((entry) => entry.checkpoint === `reach`)
        .map((entry) => entry.value),
    )
    const missing = expected.requiredStates.filter(
      (state) => !reached.has(state),
    )
    // This completion check must not outrank a driver failure after its read.
    // An unrecorded checkpoint preserves that failure as the primary error.
    return missing.length === 0
      ? pass
      : violation(
          `constructed states`,
          `constructed history did not enter ${missing.join(`, `)}`,
          `constructed reach`,
        )
  }
  return violation(`read returned`, `the reader did not return`, `order`)
}

const value: fc.Arbitrary<Value> = fc.oneof(
  { weight: 1, arbitrary: fc.constant(null) },
  { weight: 1, arbitrary: fc.constant(undefined) },
  { weight: 4, arbitrary: fc.integer({ min: 0, max: 4 }) },
)

const readCase: fc.Arbitrary<ReadCase> = fc.record({
  options: fc.record({
    direction: fc.constantFrom(`asc` as const, `desc` as const),
    nulls: fc.constantFrom(`first` as const, `last` as const),
  }),
  // Key uniqueness expresses the same language without a dependent chain.
  // Its membership check can then validate and shrink constructed histories.
  entries: fc.uniqueArray(fc.tuple(fc.integer({ min: 0, max: 15 }), value), {
    maxLength: 12,
    selector: ([key]) => key,
  }),
  n: fc.integer({ min: 0, max: 6 }),
  cursor: fc.option(fc.record({ from: value }), { nil: undefined }),
  rejected: fc.uniqueArray(fc.integer({ min: 0, max: 15 }), { maxLength: 6 }),
})

// Keep the original arbitrary and property unchanged. This additional stream
// varies the public constructor argument independently of physical null order.
const explicitPlacementReadCase: fc.Arbitrary<ReadCase> = fc
  .tuple(readCase, fc.constantFrom(`first` as const, `last` as const))
  .map(
    ([history, requestedNulls]) => ({ ...history, requestedNulls }),
    // The inverse lets the original arbitrary validate fixed and constructed
    // histories too; it still owns all row, cursor, size and key constraints.
    (input: unknown) => {
      if (typeof input !== `object` || input === null)
        throw new Error(`An explicit read history must be an object`)
      const { requestedNulls, ...history } = input as ReadCase
      if (requestedNulls !== `first` && requestedNulls !== `last`)
        throw new Error(`An explicit read must request a null placement`)
      return [history, requestedNulls]
    },
  )

const explicitReadPaths = [
  `start read`,
  `null cursor`,
  `undefined cursor`,
  `numeric cursor`,
  `zero read`,
  `rejected ties`,
] as const
type ExplicitReadPath = (typeof explicitReadPaths)[number]

function explicitPlacementState(
  options: Options,
  requestedNulls: Options[`nulls`],
  path: ExplicitReadPath,
): string {
  return `${options.direction} physical nulls ${options.nulls}, requested nulls ${requestedNulls}, ${path}`
}

function hasNonNullTie(entries: ReadonlyArray<Entry>): boolean {
  const values = entries
    .map(([, entry]) => entry)
    .filter((entry) => entry != null)
  return new Set(values).size < values.length
}

// Six generated keys retain both nullish values, an ordinary three-row tie,
// and a distinct ordinary value. Numeric cursors precede that tie in the query
// direction. Rejection leaves two accepted tied rows, so order still matters.
const explicitPlacementConstructions = ([`asc`, `desc`] as const).flatMap(
  (direction) =>
    ([`first`, `last`] as const).flatMap((nulls) => {
      const options = { direction, nulls }
      const requestedNulls = nulls === `first` ? `last` : `first`
      return explicitReadPaths.map((path) => {
        const name = explicitPlacementState(options, requestedNulls, path)
        return {
          name,
          enters: [name],
          build: (history: ReadCase): ReadCase => {
            const firstKey = history.rejected[0] ?? history.n
            const key = (offset: number) => (firstKey + offset) % 16
            const rank =
              direction === `asc` ? history.n % 3 : 2 + (history.n % 3)
            return {
              ...history,
              options: { ...options },
              requestedNulls,
              entries: [
                [key(0), null],
                [key(1), undefined],
                [key(2), rank],
                [key(3), rank],
                [key(4), rank],
                [key(5), rank + (direction === `asc` ? 1 : -1)],
              ],
              n:
                path === `zero read`
                  ? 0
                  : path === `rejected ties`
                    ? 6
                    : Math.max(5, history.n),
              cursor:
                path === `null cursor`
                  ? { from: null }
                  : path === `undefined cursor`
                    ? { from: undefined }
                    : path === `numeric cursor`
                      ? { from: direction === `asc` ? 4 : 0 }
                      : undefined,
              rejected: path === `rejected ties` ? [key(2)] : [],
            }
          },
        }
      })
    }),
)

// The four large regressions have a separate finite grammar. They retain the
// same model, driver, and named judgments, and supply no generated reach.
oracleProperty({
  id: `reverse-index.large-reads`,
  law: {
    statement: `A reversed index preserves exact query order and bounded non-null filter work when a read crosses a large nullish group.`,
    authority: `The IndexReader.take/takeFromStart and query-aware null-placement contract stated above.`,
    limits: `Four finite histories: ascending physical index, both null placements, 10,000 rows with 5,000 nullish keys, n=50, from the start or cursor 5001.`,
  },
  // What this oracle owns: the gap report judges every function in
  // reverse-index.ts by this file's tests.
  owns: [`src/indexes/reverse-index.ts`],
  histories: ([`first`, `last`] as const).flatMap((nulls) =>
    [undefined, { from: 5001 }].map((cursor): ReadCase => ({
      options: { direction: `asc`, nulls },
      entries: Array.from({ length: 10_000 }, (_, key) => [
        key,
        key % 2 === 0 ? null : key,
      ]),
      n: 50,
      cursor,
      rejected: [],
    })),
  ),
  label: ({ options, cursor }) =>
    `50 keys among 5,000 nullish keys, nulls ${options.nulls}, ${cursor ? `cursor` : `start`}`,
  model: modelRead,
  driver: driveRead,
  check: checkRead,
})

// Randomized constructions force each query direction/null placement, both
// entry points, both cursor kinds, an empty requested prefix, and a rejected
// key. All builders stay inside the original 12-row grammar; fixed large
// regressions do not satisfy these states.
function mixedGroups(history: ReadCase): ReadCase {
  const first = history.rejected[0] ?? history.n
  const second = (first + 1) % 16
  return {
    ...history,
    entries: [
      [first, null],
      [second, history.n % 5],
      ...history.entries
        .filter(([key]) => key !== first && key !== second)
        .slice(0, 10),
    ],
  }
}

oracleProperty({
  id: `reverse-index.reads`,
  law: {
    statement: `A reversed index returns the query's ordered prefix or strict cursor suffix and bounds filter calls to the accepted non-null prefix plus one call per nullish key.`,
    authority: `IndexReader.take/takeFromStart and findIndexForField's query-aware null placement; the ordered-acquisition coverage owner.`,
    limits: `Generated keys 0..15, values null/undefined/0..4, 0..12 rows, n=0..6; large fixed replays use a separate bounded domain. The query-aware reader, not legacy reversal or a custom index's capability admission.`,
  },
  owns: [`src/indexes/reverse-index.ts`],
  histories: {
    arbitrary: readCase,
    runs: 200,
    fixedSeeds: [2045],
    states: [
      `asc index, nulls first`,
      `asc index, nulls last`,
      `desc index, nulls first`,
      `desc index, nulls last`,
      `start read`,
      `cursor read`,
      `nullish cursor`,
      `nullish cursor before values`,
      `numeric cursor`,
      `zero read`,
      `filter rejection`,
      `mixed value groups`,
    ],
    constructed: requireConstructionReach<ReadCase>([
      {
        name: `nullish cursor continues into values`,
        enters: [
          `cursor read`,
          `nullish cursor`,
          `nullish cursor before values`,
        ],
        build: (history): ReadCase => ({
          ...mixedGroups(history),
          options: { ...history.options, nulls: `first` },
          cursor: { from: null },
          n: Math.max(1, history.n),
        }),
      },
      ...([`asc`, `desc`] as const).flatMap((direction) =>
        ([`first`, `last`] as const).map((nulls) => ({
          name: `${direction} index with nulls ${nulls}`,
          enters: [
            `${direction} index, nulls ${nulls}`,
            `start read`,
            `mixed value groups`,
          ],
          build: (history: ReadCase): ReadCase => ({
            ...mixedGroups(history),
            options: { direction, nulls },
            cursor: undefined,
            n: Math.max(1, history.n),
          }),
        })),
      ),
      {
        name: `nullish cursor`,
        enters: [`cursor read`, `nullish cursor`],
        build: (history) => ({ ...history, cursor: { from: null } }),
      },
      {
        name: `numeric cursor`,
        enters: [`cursor read`, `numeric cursor`],
        build: (history) => ({ ...history, cursor: { from: history.n % 5 } }),
      },
      {
        name: `zero read`,
        enters: [`zero read`],
        build: (history) => ({ ...history, n: 0 }),
      },
      {
        name: `filter rejection`,
        enters: [`start read`, `filter rejection`, `mixed value groups`],
        build: (history) => {
          const mixed = mixedGroups(history)
          return {
            ...mixed,
            cursor: undefined,
            n: Math.max(1, mixed.n),
            rejected: mixed.entries.map(([key]) => key).slice(0, 6),
            entries: mixed.entries.slice(0, 6),
          }
        },
      },
    ]),
  },
  model: modelRead,
  driver: driveRead,
  check: checkRead,
  calibrations: [
    {
      name: `omits a constructed state's observation`,
      law: `constructed reach`,
      corrupt: (trace, history) => {
        const state = modelRead(history).requiredStates[0]
        return state === undefined
          ? undefined
          : trace.filter(
              (entry) => entry.checkpoint !== `reach` || entry.value !== state,
            )
      },
    },
    {
      name: `returns an unaccepted key`,
      law: `order`,
      corrupt: (trace) =>
        trace.map((entry) => {
          if (entry.checkpoint !== `read returned`) return entry
          const actual = entry.value as ReadObservation
          return { ...entry, value: { ...actual, keys: [...actual.keys, -1] } }
        }),
    },
    {
      name: `too many non-null filter calls`,
      law: `non-null work`,
      corrupt: (trace, history) =>
        trace.map((entry) =>
          entry.checkpoint === `read returned`
            ? {
                ...entry,
                value: {
                  ...(entry.value as ReadObservation),
                  calls: modelRead(history).calls + 1,
                },
              }
            : entry,
        ),
    },
    {
      name: `repeats a nullish filter call`,
      law: `nullish work`,
      corrupt: (trace) =>
        trace.some(
          ({ checkpoint, value: observation }) =>
            checkpoint === `read returned` &&
            (observation as ReadObservation).mostNullishCalls > 0,
        )
          ? trace.map((entry) =>
              entry.checkpoint === `read returned`
                ? {
                    ...entry,
                    value: {
                      ...(entry.value as ReadObservation),
                      mostNullishCalls: 2,
                    },
                  }
                : entry,
            )
          : undefined,
    },
  ],
})

// This receiving neighbor keeps the original factory stream above intact.
// Physical null placement and the exported constructor's requested placement
// are separate legal inputs. Both feed the same array model and read-return
// comparison; no fixed history supplies its own expected answer.
oracleProperty({
  id: `reverse-index.requested-null-placement`,
  law: {
    statement: `An explicitly requested reversed null placement is independent of the physical index's null end and preserves the existing order and filter-work laws.`,
    authority: `The exported ReverseIndex constructor's nullsFirst parameter in docs/reference/classes/ReverseIndex.md; IndexReader.take/takeFromStart and the ordered-acquisition coverage owner.`,
    limits: `BTree physical asc/desc and nulls first/last, an independently explicit requested null end, generated keys0..15, values null/undefined/0..4, 0..12 rows and n0..6. The original factory grammar, four large histories and separate legacy-omission/capability tests remain. No custom comparator or external provider claim.`,
  },
  owns: [`src/indexes/reverse-index.ts`],
  histories: {
    arbitrary: explicitPlacementReadCase,
    runs: 200,
    fixedSeeds: [2046],
    states: explicitPlacementConstructions.map(({ name }) => name),
    // The shared driver also reports these original states. They remain
    // required by the original property and are measured in this neighbor.
    measured: [
      `asc index, nulls first`,
      `asc index, nulls last`,
      `desc index, nulls first`,
      `desc index, nulls last`,
      `start read`,
      `cursor read`,
      `nullish cursor`,
      `nullish cursor before values`,
      `numeric cursor`,
      `zero read`,
      `filter rejection`,
      `mixed value groups`,
    ],
    constructed: requireConstructionReach<ReadCase>(
      explicitPlacementConstructions,
    ),
    fixed: [
      {
        name: `an explicit nulls-last read over a physical nulls-first index`,
        history: {
          options: { direction: `asc`, nulls: `first` },
          requestedNulls: `last`,
          entries: [
            [1, null],
            [2, 1],
            [3, 2],
          ],
          n: 1,
          cursor: undefined,
          rejected: [],
        },
      },
    ],
  },
  label: ({ options, requestedNulls, cursor, n }) =>
    `${options.direction} physical nulls ${options.nulls}, requested nulls ${requestedNulls}, n${n}, ${cursor ? `cursor ${String(cursor.from)}` : `start`}`,
  model: modelRead,
  driver: driveRead,
  check: checkRead,
  calibrations: explicitPlacementConstructions.map(({ name }) => ({
    name: `omits ${name}`,
    history: { constructed: name },
    law: `constructed reach`,
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(
        (entry) => entry.checkpoint !== `reach` || entry.value !== name,
      ),
  })),
})

// These receiving histories add the two omitted API choices without changing
// either original stream: real factory selection and no filter argument.
const readerRouteCase: fc.Arbitrary<ReadCase> = fc
  .tuple(
    readCase,
    fc.constantFrom(`manual` as const, `factory` as const),
    fc.constantFrom(`present` as const, `absent` as const),
  )
  .map(
    ([history, readerPath, filterMode]) => ({
      ...history,
      readerPath,
      filterMode,
    }),
    (input: unknown) => {
      const { readerPath, filterMode, ...history } = input as ReadCase
      if (
        (readerPath !== `manual` && readerPath !== `factory`) ||
        (filterMode !== `present` && filterMode !== `absent`)
      )
        throw new Error(`Invalid reader receiving path`)
      return [history, readerPath, filterMode]
    },
  )

const readerRouteConstructions: ReadonlyArray<ConstructedHistory<ReadCase>> = [
  ...([`manual`, `factory`] as const).flatMap((readerPath) =>
    ([`present`, `absent`] as const).map((filterMode) => {
      const name = `${readerPath} reader with ${filterMode} filter`
      return {
        name,
        enters: [name],
        build: (history: ReadCase): ReadCase => ({
          ...mixedGroups(history),
          readerPath,
          filterMode,
          n: Math.max(1, history.n),
          cursor: undefined,
        }),
      }
    }),
  ),
  ...([`asc`, `desc`] as const).flatMap((direction) =>
    ([`first`, `last`] as const).map((nulls) => {
      const name = `factory ${direction} index, nulls ${nulls}`
      return {
        name,
        enters: [name],
        build: (history: ReadCase): ReadCase => ({
          ...mixedGroups(history),
          readerPath: `factory`,
          filterMode: `present`,
          options: { direction, nulls },
          n: Math.max(1, history.n),
          cursor: undefined,
        }),
      }
    }),
  ),
  ...([`asc`, `desc`] as const).map((direction) => ({
    name: `factory ${direction} numeric continuation`,
    enters: [`factory numeric continuation`],
    build: (history: ReadCase): ReadCase => {
      const first = history.n
      const key = (offset: number) => (first + offset) % 16
      const rank = 1 + (history.n % 3)
      return {
        ...history,
        readerPath: `factory`,
        filterMode: `present`,
        options: { direction, nulls: `last` },
        n: Math.max(1, history.n),
        entries: [
          [key(0), null],
          [key(1), rank - 1],
          [key(2), rank],
          [key(3), rank + 1],
        ],
        cursor: { from: rank },
        rejected: [],
      }
    },
  })),
]

oracleProperty({
  id: `reverse-index.reader-routes`,
  law: {
    statement: `Factory-created and manual reverse readers return the same modeled keys, with every key accepted when the optional filter is absent. A legal read returns rather than throwing.`,
    authority: `IndexReader.take/takeFromStart optional filter and findIndexForField query-aware reverse-reader contract; the existing order law above.`,
    limits: `The original bounded numeric/nullish read grammar. The factory receives one real BTree index with matching null placement and opposite direction. Filters are absent or pure key-set predicates and never throw. Setup failures are not read-law violations.`,
  },
  owns: [`src/indexes/reverse-index.ts`],
  histories: {
    arbitrary: readerRouteCase,
    runs: 200,
    fixedSeeds: [2047],
    states: [
      ...readerRouteConstructions.slice(0, 8).map(({ name }) => name),
      `factory numeric continuation`,
    ],
    measured: [
      `asc index, nulls first`,
      `asc index, nulls last`,
      `desc index, nulls first`,
      `desc index, nulls last`,
      `start read`,
      `cursor read`,
      `nullish cursor`,
      `nullish cursor before values`,
      `numeric cursor`,
      `zero read`,
      `filter rejection`,
      `mixed value groups`,
    ],
    constructed: requireConstructionReach<ReadCase>(readerRouteConstructions),
  },
  model: modelRead,
  driver: driveRead,
  check: checkRead,
  calibrations: [
    ...readerRouteConstructions.map(({ name }) => ({
      name: `omits ${name}`,
      history: { constructed: name },
      law: `constructed reach`,
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(
          (entry) =>
            entry.checkpoint !== `reach` ||
            (entry.value !== name &&
              !(
                name.endsWith(`numeric continuation`) &&
                entry.value === `factory numeric continuation`
              )),
        ),
    })),
    {
      name: `a legal read throws`,
      law: `order`,
      history: { constructed: `manual reader with present filter` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `read returned`
            ? {
                checkpoint: `read failed`,
                value: { description: `read sentinel` },
              }
            : entry,
        ),
    },
  ],
})

type CapabilityCase = {
  options: Options
  entries: Array<[number, number]>
  operation: RangeOperation
  operand: number
  advertised: Array<RangeOperation>
  physicalCapabilities?: `table`
}
const tableCapabilityState = `table capability implementation invoked`
const rangeOperations = [`gt`, `gte`, `lt`, `lte`] as const
// This is the contract's reversal relation, not production's operation helper.
const oppositeRange = { gt: `lt`, gte: `lte`, lt: `gt`, lte: `gte` } as const
function modelCapability(history: CapabilityCase) {
  const offered = history.advertised.includes(oppositeRange[history.operation])
  const direction = history.options.direction === `asc` ? -1 : 1
  const keys = history.entries
    .filter(([, rowValue]) => {
      const order = direction * (rowValue - history.operand)
      return history.operation === `gt`
        ? order > 0
        : history.operation === `gte`
          ? order >= 0
          : history.operation === `lt`
            ? order < 0
            : order <= 0
    })
    .map(([key]) => key)
    .sort((left, right) => left - right)
  return {
    offered,
    keys,
    requiredStates: constructionRequirements.get(history) ?? [],
  }
}

// The underlying index advertises only the authored operations. Calling an
// unadvertised lookup is a fixture boundary error, never an index-count law.
class AdvertisedRangeIndex extends BTreeIndex<number> {
  tableCapabilityInvoked = false

  constructor(
    private readonly advertised: ReadonlyArray<RangeOperation>,
    options: Options,
    private readonly physicalCapabilities?: `table`,
  ) {
    super(1, new PropRef([`value`]), undefined, {
      compareOptions: { ...options, stringSort: `locale` },
    })
  }
  override supports(operation: IndexOperation): boolean {
    if (this.physicalCapabilities === `table`) {
      this.tableCapabilityInvoked = true
      // The complete legal input domain returns boolean. An invalid internal
      // argument has no promised behavior; only ReverseIndex's public result
      // for the legal authored operation is judged by the unchanged model.
      const capabilities: Record<IndexOperation, boolean> = {
        eq: false,
        gt: this.advertised.includes(`gt`),
        gte: this.advertised.includes(`gte`),
        lt: this.advertised.includes(`lt`),
        lte: this.advertised.includes(`lte`),
        in: false,
        like: false,
        ilike: false,
      }
      return capabilities[operation]
    }
    return this.advertised.some((candidate) => candidate === operation)
  }
  override lookup(operation: IndexOperation, operand: unknown): Set<number> {
    if (!this.supports(operation))
      throw new Error(`Unadvertised physical lookup ${operation}`)
    return super.lookup(operation, operand)
  }
}

function driveCapability(
  history: CapabilityCase,
  observe: (checkpoint: string, value: unknown) => void,
): void {
  const physical = new AdvertisedRangeIndex(
    history.advertised,
    history.options,
    history.physicalCapabilities,
  )
  for (const [key, rowValue] of history.entries)
    physical.add(key, { value: rowValue })
  const reader = new ReverseIndex(physical, history.options.nulls === `first`)
  let supported: boolean
  try {
    supported = reader.supports(history.operation)
  } catch (error) {
    observe(`capability failed`, String(error))
    return
  }
  observe(`capability returned`, supported)
  if (physical.tableCapabilityInvoked) observe(`reach`, tableCapabilityState)
  // The authored physical capability makes this direct call legal even when
  // the reverse reader conservatively refuses optimization.
  if (history.advertised.includes(oppositeRange[history.operation])) {
    let keys: Set<number>
    try {
      keys = reader.lookup(history.operation, history.operand)
    } catch (error) {
      observe(`lookup failed`, String(error))
      return
    }
    observe(
      `lookup returned`,
      keys instanceof Set
        ? [...keys].sort((left, right) => left - right)
        : keys,
    )
  }
  const offered = history.advertised.includes(oppositeRange[history.operation])
  observe(
    `reach`,
    `${history.options.direction} ${history.operation} ${offered ? `offered` : `unavailable`}`,
  )
}

function checkCapability(
  _history: CapabilityCase,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof modelCapability>,
): Verdict {
  let observed = false
  let lookupObserved = false
  for (const { checkpoint, value: observation } of trace) {
    if (checkpoint === `capability failed`)
      return violation(
        checkpoint,
        `A legal capability read threw: ${observation}`,
        `capability`,
      )
    if (checkpoint === `capability returned`) {
      observed = true
      const result =
        differs(checkpoint, `capability`, typeof observation, `boolean`) ??
        differs(
          checkpoint,
          `capability`,
          observation !== true || expected.offered,
          true,
        )
      if (result) return result
    }
    if (checkpoint === `lookup failed`)
      return violation(
        checkpoint,
        `An advertised lookup threw: ${observation}`,
        `lookup`,
      )
    if (checkpoint === `lookup returned`) {
      lookupObserved = true
      const result = differs(checkpoint, `lookup`, observation, expected.keys)
      if (result) return result
    }
  }
  if (!observed)
    return violation(
      `capability returned`,
      `The capability read did not return`,
      `capability`,
    )
  if (expected.offered && !lookupObserved)
    return violation(
      `capability returned`,
      `The legal direct lookup has no recorded result`,
      `lookup`,
    )
  const reached = new Set(
    trace
      .filter((entry) => entry.checkpoint === `reach`)
      .map((entry) => entry.value),
  )
  const missing = expected.requiredStates.filter((state) => !reached.has(state))
  return missing.length === 0
    ? pass
    : violation(
        `constructed states`,
        `Missing ${missing.join(`, `)}`,
        `constructed reach`,
      )
}

const capabilityCase: fc.Arbitrary<CapabilityCase> = fc.record({
  options: fc.record({
    direction: fc.constantFrom(`asc` as const, `desc` as const),
    nulls: fc.constantFrom(`first` as const, `last` as const),
  }),
  entries: fc.uniqueArray(
    fc.tuple(fc.integer({ min: 0, max: 15 }), fc.integer({ min: 0, max: 4 })),
    { maxLength: 12, selector: ([key]) => key },
  ),
  operation: fc.constantFrom(...rangeOperations),
  operand: fc.integer({ min: 0, max: 4 }),
  advertised: fc.subarray([...rangeOperations], { minLength: 1 }),
})
const capabilityConstructions: ReadonlyArray<
  ConstructedHistory<CapabilityCase>
> = ([`asc`, `desc`] as const).flatMap((direction) =>
  rangeOperations.flatMap((operation) =>
    [true, false].map((offered) => {
      const name = `${direction} ${operation} ${offered ? `offered` : `unavailable`}`
      return {
        name,
        enters: [name],
        build: (history: CapabilityCase): CapabilityCase => {
          const key = history.operand
          const rank = 1 + (history.operand % 3)
          const physical = oppositeRange[operation]
          return {
            ...history,
            options: { ...history.options, direction },
            operation,
            operand: rank,
            advertised: [
              offered
                ? physical
                : rangeOperations[(rangeOperations.indexOf(physical) + 1) % 4]!,
            ],
            entries: [
              [key, rank - 1],
              [(key + 1) % 16, rank],
              [(key + 2) % 16, rank],
              [(key + 3) % 16, rank + 1],
            ],
          }
        },
      }
    }),
  ),
)

oracleProperty({
  id: `reverse-index.range-capabilities`,
  law: {
    statement: `A reverse reader reports a boolean capability, may conservatively refuse optimization, and never advertises an unavailable opposite physical range operation. A legal direct lookup returns the query-order predicate's keys.`,
    authority: `IndexReader.supports/lookup, the existing capability law above and reverse range semantics used by ordered index admission.`,
    limits: `Real BTree index restricted to a nonempty authored subset of gt/gte/lt/lte; unique numeric keys0..15 and finite values/operands0..4. Lookup membership, not Set iteration order, is promised. No eq/in/custom-index/provider or new work claim.`,
  },
  owns: [`src/indexes/reverse-index.ts`],
  histories: {
    arbitrary: capabilityCase,
    runs: 200,
    fixedSeeds: [2048],
    states: capabilityConstructions.map(({ name }) => name),
    constructed: requireConstructionReach<CapabilityCase>(
      capabilityConstructions,
    ),
  },
  model: modelCapability,
  driver: driveCapability,
  check: checkCapability,
  calibrations: [
    ...capabilityConstructions.map(({ name }) => ({
      name: `omits ${name}`,
      history: { constructed: name },
      law: `constructed reach`,
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(
          (entry) => entry.checkpoint !== `reach` || entry.value !== name,
        ),
    })),
    {
      name: `advertises an unavailable physical operation`,
      law: `capability`,
      history: { constructed: `asc gt unavailable` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `capability returned`
            ? { ...entry, value: true }
            : entry,
        ),
    },
    {
      name: `returns a non-boolean capability`,
      law: `capability`,
      history: { constructed: `asc gt offered` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `capability returned`
            ? { ...entry, value: undefined }
            : entry,
        ),
    },
    {
      name: `returns an extra lookup key`,
      law: `lookup`,
      history: { constructed: `asc gt offered` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `lookup returned`
            ? { ...entry, value: [...(entry.value as Array<number>), -1] }
            : entry,
        ),
    },
  ],
})

// Preserve the original capability grammar and its random stream above. This
// companion changes only the lawful collaborator implementation; the model,
// public driver call, conservative-refusal permission and comparison are shared.
const tableCapabilityCase: fc.Arbitrary<CapabilityCase> = capabilityCase.map(
  (history) => ({ ...history, physicalCapabilities: `table` as const }),
  (tableHistory) => {
    const history = { ...(tableHistory as CapabilityCase) }
    if (history.physicalCapabilities !== `table`)
      throw new Error(`Not a table capability history`)
    delete history.physicalCapabilities
    return history
  },
)
const tableCapabilityConstructions: ReadonlyArray<
  ConstructedHistory<CapabilityCase>
> = capabilityConstructions.map((construction) => ({
  name: `${construction.name} via table`,
  enters: [...construction.enters, tableCapabilityState],
  build: (history: CapabilityCase) => ({
    ...construction.build(history),
    physicalCapabilities: `table` as const,
  }),
}))

oracleProperty({
  id: `reverse-index.table-range-capabilities`,
  law: {
    statement: `A reverse reader reports a boolean capability, may conservatively refuse optimization, and never advertises an unavailable opposite physical range operation. A legal direct lookup returns the query-order predicate's keys.`,
    authority: `IndexReader.supports/lookup; the existing capability law and conservative-refusal decision C58-PRIVATE-MODEL:CONSERVATIVE-CAPABILITY-001.`,
    limits: `The existing numeric range capability grammar through a BTree collaborator with an exhaustive Record<IndexOperation, boolean> capability implementation. No requirement to accept optimization, no behavior promised for an invalid physical operation, and no eq/in lookup, provider or Work claim.`,
  },
  owns: [`src/indexes/reverse-index.ts`],
  histories: {
    arbitrary: tableCapabilityCase,
    runs: 200,
    fixedSeeds: [2048],
    states: [
      ...capabilityConstructions.map(({ name }) => name),
      tableCapabilityState,
    ],
    constructed: requireConstructionReach<CapabilityCase>(
      tableCapabilityConstructions,
    ),
  },
  model: modelCapability,
  driver: driveCapability,
  check: checkCapability,
  calibrations: [
    {
      name: `omits actual table capability invocation`,
      history: { constructed: `asc gt offered via table` },
      law: `constructed reach`,
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(
          (entry) =>
            entry.checkpoint !== `reach` ||
            entry.value !== tableCapabilityState,
        ),
    },
    {
      name: `returns a non-boolean table capability`,
      history: { constructed: `asc gt offered via table` },
      law: `capability`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `capability returned`
            ? { ...entry, value: undefined }
            : entry,
        ),
    },
  ],
})
