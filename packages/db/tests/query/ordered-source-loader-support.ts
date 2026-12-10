// Shared fixtures for the OrderedSourceLoader tests: a deferred promise, the
// ordered-window request options, and the order-by info that the loader reads.
// The ordering laws are owned by ordered-source-loader-oracle.test.ts.
import { PropRef } from '../../src/query/ir.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { buildCursor, buildCursorCurrent } from '../../src/utils/cursor.js'
import { readOrderedPrefixKeys } from '../../src/utils/index-optimization.js'
import type {
  CollectionSubscription,
  ReleaseLoadSubset,
} from '../../src/collection/subscription.js'
import type { IndexReader } from '../../src/indexes/base-index.js'
import type { OrderByOptimizationInfo } from '../../src/query/compiler/order-by.js'
import type {
  LoadSubsetOptions,
  LoadSubsetRequestResult,
} from '../../src/types.js'
import type { OrderedSourceLoader } from '../../src/query/live/ordered-source-loader.js'

export const pendingPromise = (loader: OrderedSourceLoader) =>
  (loader as unknown as { pending: Promise<unknown> | undefined }).pending

export type RequestOptions = LoadSubsetOptions & {
  minValues?: Array<unknown>
  onLoadSubsetResult?: (
    result: LoadSubsetRequestResult,
    acquisition: LoadSubsetOptions,
    release: ReleaseLoadSubset,
  ) => void
}

// requestLimitedSnapshot receives minValues, but its result callback reports
// the adapter acquisition's cursor. Preserve that distinction before the fake
// exposes the acquisition to the loader or records its release identity.
export function withFakeOrderedCursor<T extends LoadSubsetOptions>(
  acquisition: T,
  request: RequestOptions,
): T {
  if (request.cursor)
    return acquisition.cursor === request.cursor
      ? acquisition
      : { ...acquisition, cursor: request.cursor }
  if (request.minValues === undefined) return acquisition
  const orderBy = request.orderBy ?? []
  const whereFrom = buildCursor(orderBy, request.minValues)
  const whereCurrent = buildCursorCurrent(orderBy, request.minValues)
  return whereFrom && whereCurrent
    ? { ...acquisition, cursor: { whereFrom, whereCurrent } }
    : acquisition
}

export function createDeferred() {
  let resolve!: () => void
  let reject!: (error: unknown) => void
  const promise = new Promise<void>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

type SourceRow = {
  key?: string | number
  value: object
}
type SourceRows = () => ReadonlyArray<SourceRow>

// These component fixtures have no subscription predicate or optimistic
// overlay. Their source rows are exactly the supplied rows. A row without an
// authored key gets its stable position as a fixture-only key for index counts.
const keyedRows = (rows: ReadonlyArray<SourceRow>) =>
  rows.map<[string | number, object]>(({ key, value }, position) => {
    const id = `id` in value ? value.id : undefined
    return [
      key ?? (typeof id === `string` || typeof id === `number` ? id : position),
      value,
    ]
  })

const testIndexSources = new WeakMap<IndexReader, { rows?: SourceRows }>()

function createTestIndex(
  compareOptions: OrderByOptimizationInfo[`orderBy`][number][`compareOptions`],
) {
  const index = new BTreeIndex(0, new PropRef([`rank`]), undefined, {
    compareOptions,
  })
  const source: { rows?: SourceRows } = {}
  testIndexSources.set(index, source)
  const rangeQuery = index.rangeQuery.bind(index)
  index.rangeQuery = (options) => {
    if (!source.rows) throw new Error(`Ordered-loader test index is unbound`)
    index.build(keyedRows(source.rows()))
    return rangeQuery(options)
  }
  return index
}

// Complete only the controlled subscription boundary that the real loader
// reads. Request callbacks and their schedules stay with each fixture. Keep a
// pure source reader separate when readOrderedSnapshot deliberately throws or
// counts loader reads. Native compiler receivers retain their actual index.
export function fakeOrderedLoaderSubscription<
  T extends {
    readOrderedSnapshot?: (
      options: LoadSubsetOptions,
    ) => ReadonlyArray<SourceRow>
    setOrderByIndex?: (index: IndexReader) => void
  },
>(fixture: T, sourceRows?: SourceRows): T & CollectionSubscription {
  let orderByIndex: IndexReader | undefined
  const subscription = Object.assign(
    Object.defineProperties({}, Object.getOwnPropertyDescriptors(fixture)),
    {
      readOrderedSnapshot: fixture.readOrderedSnapshot ?? (() => []),
      setOrderByIndex(index: IndexReader) {
        orderByIndex = index
        const source = testIndexSources.get(index)
        if (source) source.rows = rows
        fixture.setOrderByIndex?.(index)
      },
      // The subscription reads its ordered prefix through the bound index.
      countSourceRows(boundaryValue: unknown, nullsFirst: boolean) {
        const source = new Map(keyedRows(rows()))
        let count = 0
        for (const key of readOrderedPrefixKeys(
          orderByIndex!,
          boundaryValue,
          nullsFirst,
        ))
          if (source.has(key)) count++
        return count
      },
    },
  )
  const rows = sourceRows ?? (() => subscription.readOrderedSnapshot({}))
  // CollectionSubscription also owns lifecycle state outside this component
  // boundary. The fixture supplies request methods used by its declared path.
  return subscription as T & CollectionSubscription
}

export function createOrderByInfo(
  overrides: Partial<OrderByOptimizationInfo> = {},
): OrderByOptimizationInfo {
  const info: OrderByOptimizationInfo = {
    sourceId: `source`,
    alias: `row`,
    orderBy: [
      {
        expression: new PropRef([`row`, `rank`]),
        compareOptions: {
          direction: `asc`,
          nulls: `first`,
          stringSort: `lexical`,
        },
      },
    ],
    offset: 0,
    limit: 1,
    comparator: (left, right) =>
      (left?.rank as number) - (right?.rank as number),
    valueExtractorForRawRow: (row) => row.rank,
    index: undefined,
    dataNeeded: () => 1,
    requiresFullSource: false,
    // A finite provider, not an eager source: its rows are not all installed.
    sourceHoldsAllRows: false,
    ...overrides,
  }
  if (!Object.hasOwn(overrides, `index`))
    info.index = createTestIndex(info.orderBy[0]!.compareOptions)
  return info
}
