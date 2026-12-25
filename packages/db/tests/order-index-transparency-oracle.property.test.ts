/**
 * # Does an ordering index change a public read?
 *
 * An ordered `currentStateAsChanges` read takes its keys from an orderBy index
 * when one exists, and from a sort of the live rows when none does. The two
 * routes must return the same keys. This oracle owns that promise for a
 * single-column numeric orderBy over a BTree index in either physical
 * direction, read in either direction. A read whose direction differs from
 * the index's physical direction is served by a ReverseIndex; a read that
 * matches it walks the BTree natively. It is checked on the keys that
 * `collection.currentStateAsChanges({ where, orderBy, limit })` returns.
 *
 * ```ts
 * indexed.currentStateAsChanges({ where, orderBy, limit })   // → the same keys as the unindexed read and the model
 * indexed.currentStateAsChanges({ orderBy, limit: Number.NaN }) // → throws RangeError on both routes, before any row is read
 * ```
 *
 * The rows have distinct priorities, so each order has one correct sequence
 * and tie order is not part of this law (the cursor oracle owns ties). The
 * model takes the live rows that match the optional `group` predicate, sorts
 * them by priority in the requested direction, and keeps the first `limit` of
 * them. No limit returns all rows. A limit is a PostgreSQL window count
 * (the `snapshot-limit-window-count` changeset): a fraction rounds to the
 * nearest integer with halves away from zero, and a limit that rounds below
 * zero, `NaN`, an infinity, or 2^63 or more throws `RangeError` before any
 * row is read, on both routes.
 *
 * Each history builds two collections with the same rows and the same group
 * index. Only one has the orderBy index. The driver reads both, and the check
 * compares each read with the model.
 */
import { fc } from '@fast-check/vitest'
import { describe } from 'vitest'
import { createCollection } from '../src/collection/index.js'
import { BTreeIndex } from '../src/indexes/btree-index.js'
import { readExactBucket } from '../src/indexes/index-runtime.js'
import { Func, PropRef, Value } from '../src/query/ir.js'
import { mockSyncCollectionOptions } from './utils'
import { oracleProperty, pass, violation } from './oracle-config.js'
import type { BasicExpression } from '../src/query/ir.js'

type Row = { priority: number; group: `x` | `y` | `z` }

const keyOf = (row: Row) => `r${row.priority}`

type Transparency = {
  rows: Array<Row>
  direction: `asc` | `desc`
  /** The physical direction of the BTree index on `priority`. */
  indexDirection: `asc` | `desc`
  whereGroup: `x` | `z` | null
  limit: number | undefined
}

/** The keys a read returned, or the name of the error it threw. */
type Read = Array<string | number> | { threw: string }

type Reads = {
  indexed: Read
  unindexed: Read
  /** Row reads each route served during the read, after the setup. */
  rowReads: { indexed: number; unindexed: number }
  /** Exact-bucket lookups the indexed read made: the selective bypass ran. */
  bucketLookups: number
}

const limitArb = fc.oneof(
  fc.constant(undefined),
  fc.constantFrom(Number.NaN, -1, Number.POSITIVE_INFINITY, 2 ** 63),
  fc.constantFrom(0, 0.4, 1.5, 2.5, 3.49),
  fc.integer({ min: 1, max: 8 }),
)

// `z` is rare, so a filter on it can select a bucket under the bypass cap of
// size / 8 (see change-events.ts), while `x` and `y` are too large to qualify.
const rowsArb: fc.Arbitrary<Array<Row>> = fc.uniqueArray(
  fc.record({
    priority: fc.integer({ min: -30, max: 30 }),
    group: fc.constantFrom(
      `x` as const,
      `y` as const,
      `x` as const,
      `y` as const,
      `z` as const,
    ),
  }),
  { selector: (row) => row.priority, minLength: 1, maxLength: 40 },
)

const transparencyArb: fc.Arbitrary<Transparency> = fc.record({
  rows: rowsArb,
  direction: fc.constantFrom(`asc` as const, `desc` as const),
  indexDirection: fc.constantFrom(`asc` as const, `desc` as const),
  whereGroup: fc.constantFrom(null, `x` as const, `z` as const),
  limit: limitArb,
})

const fixedRows: Array<Row> = Array.from({ length: 12 }, (_, i) => ({
  priority: i - 4,
  group: i % 3 === 0 ? (`x` as const) : (`y` as const),
}))

// Forty rows, two of them `z`: the `z` bucket (2) fits under size / 8 (5), so
// an indexed read filtered on `z` takes the selective bypass.
const smallBucketRows: Array<Row> = Array.from({ length: 40 }, (_, i) => ({
  priority: i - 20,
  group:
    i === 7 || i === 30
      ? (`z` as const)
      : i % 2 === 0
        ? (`x` as const)
        : (`y` as const),
}))

// The model's own window count: halves round away from zero. A limit that is
// not finite, that rounds below zero, or that rounds to 2^63 or more is refused.
const takePrefix = <K>(
  keys: Array<K>,
  limit: number | undefined,
): Array<K> | { threw: string } => {
  if (limit === undefined) return keys
  if (!Number.isFinite(limit) || limit <= -0.5) return { threw: `RangeError` }
  const rounded = limit < 0 ? Math.ceil(limit - 0.5) : Math.floor(limit + 0.5)
  if (rounded >= 2 ** 63) return { threw: `RangeError` }
  return keys.slice(0, Math.max(rounded, 0))
}

function build(id: string, history: Transparency, indexed: boolean) {
  const options = mockSyncCollectionOptions<Row>({
    id,
    getKey: keyOf,
    initialData: [],
  })
  const collection = createCollection(options)
  options.utils.begin()
  for (const row of history.rows)
    options.utils.write({ type: `insert`, value: row })
  options.utils.commit()
  collection.createIndex((row) => row.group, { indexType: BTreeIndex })
  if (indexed) {
    if (history.indexDirection === `asc`) {
      collection.createIndex((row) => row.priority, {
        indexType: BTreeIndex,
      })
    } else {
      collection.createIndex((row) => row.priority, {
        indexType: BTreeIndex,
        options: { compareOptions: { direction: `desc`, nulls: `first` } },
      })
    }
  }
  return collection
}

/**
 * Counts the row reads that a collection serves from this call on: each public
 * read method, and each stored-row scan at the source, which an unindexed
 * snapshot takes through `_state.visitEntriesPassing` rather than through the
 * public methods.
 */
function countRowReads(collection: ReturnType<typeof build>): () => number {
  let reads = 0
  const get = collection.get.bind(collection)
  collection.get = (key) => {
    reads++
    return get(key)
  }
  const entries = collection.entries.bind(collection)
  collection.entries = () => {
    reads++
    return entries()
  }
  const values = collection.values.bind(collection)
  collection.values = () => {
    reads++
    return values()
  }
  const has = collection.has.bind(collection)
  collection.has = (key) => {
    reads++
    return has(key)
  }
  const state = (
    collection as unknown as {
      _state: { visitEntriesPassing: (...args: Array<unknown>) => unknown }
    }
  )._state
  const visit = state.visitEntriesPassing.bind(state)
  state.visitEntriesPassing = (...args) => {
    reads++
    return visit(...args)
  }
  return () => reads
}

/** Counts the exact-bucket lookups that every index of a collection serves. */
function countBucketLookups(
  collection: ReturnType<typeof build>,
): () => number {
  let lookups = 0
  for (const index of collection.indexes.values()) {
    const counted = index as unknown as {
      [readExactBucket]?: (value: unknown) => unknown
    }
    const lookup = counted[readExactBucket]
    if (!lookup) continue
    counted[readExactBucket] = (value: unknown) => {
      lookups++
      return lookup.call(index, value)
    }
  }
  return () => lookups
}

function readKeys(
  collection: ReturnType<typeof build>,
  history: Transparency,
): { read: Read; rowReads: number; bucketLookups: number } {
  const rowReads = countRowReads(collection)
  const bucketLookups = countBucketLookups(collection)
  const where: BasicExpression<boolean> | undefined =
    history.whereGroup === null
      ? undefined
      : new Func(`eq`, [new PropRef([`group`]), new Value(history.whereGroup)])
  let changes: ReturnType<typeof collection.currentStateAsChanges>
  try {
    changes = collection.currentStateAsChanges({
      ...(where ? { where } : {}),
      orderBy: [
        {
          expression: new PropRef([`priority`]),
          compareOptions: {
            direction: history.direction,
            nulls: `first`,
            stringSort: `locale`,
          },
        },
      ],
      ...(history.limit === undefined ? {} : { limit: history.limit }),
    })
  } catch (error) {
    return {
      read: { threw: error instanceof Error ? error.name : String(error) },
      rowReads: rowReads(),
      bucketLookups: bucketLookups(),
    }
  }
  return {
    read: changes === undefined ? [] : changes.map((change) => change.key),
    rowReads: rowReads(),
    bucketLookups: bucketLookups(),
  }
}

describe(`Ordering index transparency oracle`, () => {
  oracleProperty<Transparency, { keys: Read }>({
    id: `order-index.transparency`,
    law: {
      statement: `For every ordered currentStateAsChanges read on a collection with a BTree orderBy index in either physical direction, the returned keys equal the keys the same read returns without that index: the first limit live rows matching the where clause in the requested direction, where the limit is a window count: a fraction rounds with halves away from zero, no limit returns every row, and a limit that rounds below zero, NaN, an infinity, or 2^63 or more throws RangeError before any row is read, on both routes.`,
      authority: `Index transparency for ordered reads: cursor.selective-ordered-snapshot (cursor-oracle.property.test.ts) states that an index preserves ordered-read results. The limit rule is the window count of currentStateAsChanges (changeset snapshot-limit-window-count, #2571) as documented on CurrentStateAsChangesOptions.limit in packages/db/src/types.ts, which names 2^63 as a rejected count.`,
      limits: `Single numeric orderBy with nulls first, 1..40 rows with distinct priorities in -30..30, an optional eq filter on group in x, z (z rare, so the bypass takes it only under the size / 8 cap), a BTree index in either physical direction (a read against the other direction is served by a ReverseIndex), and limits undefined, NaN, -1, Infinity, 2^63, 0, 0.4, 1.5, 2.5, 3.49 or 1..8. Tie order is outside this law (rows have distinct priorities). Route coverage is limited: the selective bypass is observed by its exact-bucket lookup on the where index (reach state "selective bypass lookup"), and a bypass that returns wrong keys is caught by the keys law. No law observes the choice between the index walk and a ReverseIndex, or whether an index serves the read: a route change that keeps the keys equal is not checked here. Row reads are counted at the source, through the public methods and _state.visitEntriesPassing.`,
    },
    owns: [
      `src/collection/change-events.ts`,
      `src/indexes/btree-index.ts`,
      `src/utils/index-optimization.ts#findIndexForField`,
    ],
    histories: {
      arbitrary: transparencyArb,
      runs: 40,
      fixedSeeds: [20261222],
      states: [
        `indexed NaN limit`,
        `indexed zero limit`,
        `indexed fractional limit`,
        `indexed filtered limit`,
        `indexed descending limit`,
        `reverse index descending limit`,
        `window count at 2^63`,
        `selective bypass lookup`,
      ],
      constructed: [
        {
          name: `indexed NaN limit`,
          enters: [`indexed NaN limit`],
          build: (base): Transparency => ({
            ...base,
            rows: fixedRows,
            direction: `asc`,
            indexDirection: `asc`,
            whereGroup: null,
            limit: Number.NaN,
          }),
        },
        {
          name: `indexed zero limit`,
          enters: [`indexed zero limit`],
          build: (base): Transparency => ({
            ...base,
            rows: fixedRows,
            direction: `asc`,
            indexDirection: `asc`,
            whereGroup: null,
            limit: 0,
          }),
        },
        {
          name: `indexed fractional limit`,
          enters: [`indexed fractional limit`],
          build: (base): Transparency => ({
            ...base,
            rows: fixedRows,
            direction: `asc`,
            indexDirection: `asc`,
            whereGroup: null,
            limit: 2.5,
          }),
        },
        {
          name: `indexed filtered limit`,
          enters: [`indexed filtered limit`],
          build: (base): Transparency => ({
            ...base,
            rows: fixedRows,
            direction: `asc`,
            indexDirection: `asc`,
            whereGroup: `x`,
            limit: 2,
          }),
        },
        {
          name: `indexed descending limit`,
          enters: [`indexed descending limit`],
          build: (base): Transparency => ({
            ...base,
            rows: fixedRows,
            direction: `desc`,
            indexDirection: `desc`,
            whereGroup: null,
            limit: 3,
          }),
        },
        {
          name: `reverse index descending limit`,
          enters: [`reverse index descending limit`],
          build: (base): Transparency => ({
            ...base,
            rows: fixedRows,
            direction: `desc`,
            indexDirection: `asc`,
            whereGroup: null,
            limit: 3,
          }),
        },
        {
          name: `selective bypass with a small bucket`,
          enters: [`selective bypass lookup`],
          build: (base): Transparency => ({
            ...base,
            rows: smallBucketRows,
            direction: `asc`,
            indexDirection: `asc`,
            whereGroup: `z`,
            limit: undefined,
          }),
        },
        {
          name: `selective bypass with a small bucket in descending order`,
          enters: [`selective bypass lookup`],
          build: (base): Transparency => ({
            ...base,
            rows: smallBucketRows,
            direction: `desc`,
            indexDirection: `asc`,
            whereGroup: `z`,
            limit: 1,
          }),
        },
        {
          name: `window count at 2^63`,
          enters: [`window count at 2^63`],
          build: (base): Transparency => ({
            ...base,
            rows: fixedRows,
            direction: `asc`,
            indexDirection: `asc`,
            whereGroup: null,
            limit: 2 ** 63,
          }),
        },
      ],
    },
    model: (history) => {
      const matching = history.rows
        .filter(
          (row) =>
            history.whereGroup === null || row.group === history.whereGroup,
        )
        .sort((a, b) =>
          history.direction === `asc`
            ? a.priority - b.priority
            : b.priority - a.priority,
        )
      return { keys: takePrefix(matching.map(keyOf), history.limit) }
    },
    driver: (history, observe) => {
      if (Number.isNaN(history.limit)) observe(`reach`, `indexed NaN limit`)
      if (history.limit === 0) observe(`reach`, `indexed zero limit`)
      if (history.limit === 2.5) observe(`reach`, `indexed fractional limit`)
      if (history.whereGroup !== null && history.limit === 2)
        observe(`reach`, `indexed filtered limit`)
      if (history.direction === `desc` && history.indexDirection === `desc`)
        observe(`reach`, `indexed descending limit`)
      if (history.direction === `desc` && history.indexDirection === `asc`)
        observe(`reach`, `reverse index descending limit`)
      if (history.limit === 2 ** 63) observe(`reach`, `window count at 2^63`)
      const token = `${Date.now()}-${Math.random().toString(36).slice(2)}`
      const indexed = readKeys(
        build(`transparency-indexed-${token}`, history, true),
        history,
      )
      const unindexed = readKeys(
        build(`transparency-scan-${token}`, history, false),
        history,
      )
      // Reach is route-level: the selective bypass ran only when the indexed
      // read looked up an exact bucket of its where index.
      if (indexed.bucketLookups > 0) observe(`reach`, `selective bypass lookup`)
      observe(`result`, {
        indexed: indexed.read,
        unindexed: unindexed.read,
        rowReads: { indexed: indexed.rowReads, unindexed: unindexed.rowReads },
        bucketLookups: indexed.bucketLookups,
      } satisfies Reads)
    },
    check: (_history, trace, expected) => {
      const entry = trace.find((item) => item.checkpoint === `result`)
      if (!entry)
        return violation(`result`, `missing result`, `ordered read keys`)
      const actual = entry.value as Reads
      if (JSON.stringify(actual.indexed) !== JSON.stringify(expected.keys)) {
        return violation(
          `result.indexed`,
          `expected ${JSON.stringify(expected.keys)}, indexed read returned ${JSON.stringify(actual.indexed)}`,
          `indexed ordered read`,
        )
      }
      if (JSON.stringify(actual.unindexed) !== JSON.stringify(expected.keys)) {
        return violation(
          `result.unindexed`,
          `expected ${JSON.stringify(expected.keys)}, unindexed read returned ${JSON.stringify(actual.unindexed)}`,
          `unindexed ordered read`,
        )
      }
      if (
        !Array.isArray(expected.keys) &&
        (actual.rowReads.indexed !== 0 || actual.rowReads.unindexed !== 0)
      ) {
        return violation(
          `result.rowReads`,
          `expected no row read before RangeError, indexed route read ${actual.rowReads.indexed} rows and unindexed route read ${actual.rowReads.unindexed}`,
          `invalid limit reads no row`,
        )
      }
      return pass
    },
    calibrations: [
      {
        name: `rejects an indexed NaN read that returns a row instead of throwing`,
        history: { constructed: `indexed NaN limit` },
        law: `indexed ordered read`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `result`
              ? {
                  ...entry,
                  value: { ...(entry.value as Reads), indexed: [`r-4`] },
                }
              : entry,
          ),
      },
      {
        name: `rejects an invalid-limit read that reads a row before throwing`,
        history: { constructed: `indexed NaN limit` },
        law: `invalid limit reads no row`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `result`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as Reads),
                    rowReads: { indexed: 1, unindexed: 0 },
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects an unindexed read that scans stored rows before throwing`,
        history: { constructed: `indexed NaN limit` },
        law: `invalid limit reads no row`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `result`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as Reads),
                    rowReads: { indexed: 0, unindexed: 1 },
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects an unindexed read that drops its first row`,
        history: { constructed: `indexed filtered limit` },
        law: `unindexed ordered read`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `result`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as Reads),
                    unindexed: (
                      (entry.value as Reads).unindexed as Array<string | number>
                    ).slice(1),
                  },
                }
              : entry,
          ),
      },
    ],
  })
})
