import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BTreeIndex,
  and,
  coalesce,
  createCollection,
  createEffect,
  createLiveQueryCollection,
  createTransaction,
  eq,
  gt,
  isNull,
  isUndefined,
  localOnlyCollectionOptions,
  not,
  toArray,
} from '../../src/index.js'
import { createLiveQueryObserver } from '../../src/live-query-observer.js'
import { caseWhen } from '../../src/query/builder/functions.js'
import { buildQuery } from '../../src/query/builder/index.js'
import {
  CollectionRef,
  PropRef,
  UnionAll,
  UnionFrom,
} from '../../src/query/ir.js'
import {
  areWatchedPathsEqual,
  extractWatchedPathsForSource,
  filterUnchangedUpdates,
  mergeWatchedPaths,
  normalizeWatchedPaths,
} from '../../src/query/live/utils.js'
import type { CollectionChangesManager } from '../../src/collection/changes.js'
import type { CollectionImpl } from '../../src/collection/index.js'
import type { QueryIR, Value } from '../../src/query/ir.js'

function getChangesManager<T extends object, TKey extends string | number>(
  collection: CollectionImpl<T, TKey>,
): CollectionChangesManager<T, TKey> {
  return (
    collection as unknown as {
      _changes: CollectionChangesManager<T, TKey>
    }
  )._changes
}

interface TestEvent {
  _id: string
  SportId: number
  IsLive: boolean
  StartEventDate: number
  EventName: string
  MarketsCount: number
  Score: string
  Settings: {
    IsBetBuilderEnabled: boolean
    EarlyPayout: boolean
    VolatileFlag: number
  }
}

interface ProbeRow {
  id: string
  name: string
  odds: number
  active?: boolean
  rank?: number
  sportId?: number
  parentId?: string | null
  title?: string
}

let nextId = 0
function uid(prefix: string): string {
  nextId += 1
  return `${prefix}-${nextId}`
}

const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    if (fn) await fn()
  }
})

function makeEvent(id: string, overrides: Partial<TestEvent> = {}): TestEvent {
  return {
    _id: id,
    SportId: 1,
    IsLive: false,
    StartEventDate: 1000,
    EventName: `Match ${id}`,
    MarketsCount: 10,
    Score: `0-0`,
    Settings: {
      IsBetBuilderEnabled: false,
      EarlyPayout: false,
      VolatileFlag: 0,
    },
    ...overrides,
  }
}

function createSyncSource<T extends { _id: string }>(initial: Array<T>) {
  let ops: {
    begin: () => void
    write: (msg: { type: `insert` | `update` | `delete`; value: T }) => void
    commit: () => void
    markReady: () => void
  } | null = null

  const collection = createCollection<T, string>({
    id: uid(`test-source`),
    getKey: (row) => row._id,
    autoIndex: `eager`,
    defaultIndexType: BTreeIndex,
    sync: {
      sync: (params) => {
        ops = params
        params.begin()
        for (const row of initial) {
          params.write({ type: `insert`, value: row })
        }
        params.commit()
        params.markReady()
      },
    },
  })

  cleanups.push(() => collection.cleanup({ dependents: true }))

  return {
    collection,
    commit(writes: Array<{ type: `insert` | `update` | `delete`; value: T }>) {
      if (!ops) throw new Error(`sync not started`)
      ops.begin()
      for (const w of writes) ops.write(w)
      ops.commit()
    },
  }
}

function createProbeSource<T extends { id: string }>(
  initialRows: Array<T> = [],
  extraConfig: Record<string, unknown> = {},
) {
  let ctx: {
    begin: () => void
    write: (
      msg:
        | { type: `insert` | `update`; value: T }
        | { type: `delete`; key: string }
        | { type: `delete`; value: T },
    ) => void
    truncate: () => void
    commit: () => void
    markReady: () => void
  } | null = null

  const collection = createCollection<T, string>({
    id: uid(`probe-src`),
    getKey: (r) => r.id,
    gcTime: Number.POSITIVE_INFINITY,
    ...extraConfig,
    sync: {
      sync: (params) => {
        ctx = params as typeof ctx
        params.begin()
        for (const r of initialRows) {
          params.write({ type: `insert`, value: r })
        }
        params.commit()
        params.markReady()
      },
      rowUpdateMode: `full`,
    },
  }) as unknown as CollectionImpl<T, string>

  cleanups.push(() => collection.cleanup({ dependents: true }))

  return {
    collection,
    commit(
      ops: Array<
        | { type: `insert` | `update`; value: T }
        | { type: `delete`; key: string }
        | { type: `delete`; value: T }
      >,
    ) {
      if (!ctx) throw new Error(`sync not started`)
      ctx.begin()
      for (const op of ops) ctx.write(op)
      ctx.commit()
    },
    resync(rows: Array<T>) {
      if (!ctx) throw new Error(`sync not started`)
      ctx.begin()
      ctx.truncate()
      for (const r of rows) ctx.write({ type: `insert`, value: r })
      ctx.commit()
    },
  }
}

describe(`watched-path utilities`, () => {
  it(`normalizes, deduplicates with length-prefixed keys, and subsumes deeper paths`, () => {
    const normalized = normalizeWatchedPaths([
      [`Settings`, `IsBetBuilderEnabled`],
      [`a\0b`, `c`],
      [`a`, `b\0c`],
      [`a.b`, `c`],
      [`a`, `b.c`],
      [`Settings`],
      [`Meta`, `deep`, `leaf`],
      [`Meta`, `deep`],
      [`a\0b`, `c`],
    ])

    expect(normalized.flatKeys).toEqual([`Settings`])
    expect(normalized.nestedPaths).toEqual([
      [`a\0b`, `c`],
      [`a`, `b\0c`],
      [`a.b`, `c`],
      [`a`, `b.c`],
      [`Meta`, `deep`],
    ])
  })

  it(`merges watched paths across subscribers with subsumption`, () => {
    const merged = mergeWatchedPaths([
      {
        flatKeys: [`id`],
        nestedPaths: [
          [`Settings`, `a`],
          [`Meta`, `x`, `y`],
        ],
      },
      { flatKeys: [`Settings`, `id`], nestedPaths: [[`Meta`, `x`]] },
    ])
    expect(merged.flatKeys).toEqual([`id`, `Settings`])
    expect(merged.nestedPaths).toEqual([[`Meta`, `x`]])
  })

  it(`compares watched paths with Object.is (-0 vs 0) and deep row equality`, () => {
    const watched = normalizeWatchedPaths([[`n`], [`obj`], [`nested`, `flag`]])
    expect(
      areWatchedPathsEqual(
        { n: 0, obj: { a: 1 }, nested: { flag: true }, volatile: 1 },
        { n: 0, obj: { a: 1 }, nested: { flag: true }, volatile: 2 },
        watched,
      ),
    ).toBe(true)
    expect(
      areWatchedPathsEqual(
        { n: 0, obj: { a: 1 }, nested: { flag: true } },
        { n: -0, obj: { a: 1 }, nested: { flag: true } },
        watched,
      ),
    ).toBe(false)
    expect(
      areWatchedPathsEqual(
        { n: 0, obj: { a: 1 }, nested: { flag: true } },
        { n: 0, obj: { a: 2 }, nested: { flag: true } },
        watched,
      ),
    ).toBe(false)
  })

  it(`filterUnchangedUpdates preserves intra-batch ordering after a key becomes dirty`, () => {
    const watched = normalizeWatchedPaths([[`name`]])
    const sentRows = new Map<
      string,
      { id: string; name: string; odds: number }
    >([[`k1`, { id: `k1`, name: `A`, odds: 1 }]])
    const filtered = filterUnchangedUpdates(
      [
        {
          type: `update`,
          key: `k1`,
          value: { id: `k1`, name: `B`, odds: 1 },
          previousValue: { id: `k1`, name: `A`, odds: 1 },
        },
        {
          type: `update`,
          key: `k1`,
          value: { id: `k1`, name: `A`, odds: 2 },
          previousValue: { id: `k1`, name: `B`, odds: 1 },
        },
      ],
      sentRows,
      watched,
    )
    // Second update equals original sentRows.get('k1'), but k1 is already dirty in this batch so it must pass through.
    expect(filtered).toHaveLength(2)
  })

  it(`fails closed on unions, bare whole-alias refs, arrays in select, fn.having, and unknown IR nodes`, () => {
    const src = createProbeSource<ProbeRow>([{ id: `1`, name: `A`, odds: 1 }])
    const untypedCollection = src.collection as unknown as CollectionImpl<
      any,
      string | number,
      any,
      any,
      any
    >
    const refA = new CollectionRef(untypedCollection, `a`)
    const refB = new CollectionRef(untypedCollection, `b`)

    // unionFrom
    const unionFromQuery: QueryIR = {
      from: new UnionFrom([refA, refB]),
      select: { id: new PropRef([`a`, `id`], `a`, refA.bindingId) },
    }
    expect(
      extractWatchedPathsForSource(unionFromQuery, refA.sourceId),
    ).toBeNull()

    // unionAll
    const branchA: QueryIR = {
      from: refA,
      select: { id: new PropRef([`a`, `id`], `a`, refA.bindingId) },
    }
    const branchB: QueryIR = {
      from: refB,
      select: { id: new PropRef([`b`, `id`], `b`, refB.bindingId) },
    }
    const unionAllQuery: QueryIR = {
      from: new UnionAll([branchA, branchB]),
    }
    expect(
      extractWatchedPathsForSource(unionAllQuery, refA.sourceId),
    ).toBeNull()

    // bare whole-alias ref outside isUndefined/isNull
    const bareRefQuery: QueryIR = {
      from: refA,
      select: { whole: new PropRef([`a`], `a`, refA.bindingId) },
    }
    expect(extractWatchedPathsForSource(bareRefQuery, refA.sourceId)).toBeNull()

    // array in select
    const arraySelectQuery: QueryIR = {
      from: refA,
      select: {
        pair: [
          new PropRef([`a`, `id`], `a`, refA.bindingId),
          new PropRef([`a`, `name`], `a`, refA.bindingId),
        ] as unknown as QueryIR[`select`],
      } as unknown as QueryIR[`select`],
    }
    expect(
      extractWatchedPathsForSource(arraySelectQuery, refA.sourceId),
    ).toBeNull()

    // fn.having
    const fnHavingQuery = buildQuery((q) =>
      q
        .from({ e: src.collection })
        .groupBy(({ e }) => [e.name])
        .fn.having(() => true)
        .select(({ e }) => ({ name: e.name })),
    )
    expect(
      extractWatchedPathsForSource(
        fnHavingQuery,
        (fnHavingQuery.from as CollectionRef).sourceId,
      ),
    ).toBeNull()

    // unknown expression node in where
    const unknownExprQuery: QueryIR = {
      from: refA,
      where: [{ type: `unknownExpr` } as unknown as Value<boolean>],
      select: { id: new PropRef([`a`, `id`], `a`, refA.bindingId) },
    }
    expect(
      extractWatchedPathsForSource(unknownExprQuery, refA.sourceId),
    ).toBeNull()

    // non-PropRef spread sentinel in select
    const rawSpreadQuery: QueryIR = {
      from: refA,
      select: {
        __SPREAD_SENTINEL__a__1: true as unknown as Value<boolean>,
      },
    }
    expect(
      extractWatchedPathsForSource(rawSpreadQuery, refA.sourceId),
    ).toBeNull()
  })
})

describe(`CollectionSubscriber watched-path update suppression`, () => {
  it(`suppresses volatile updates on projected live queries and retracts cleanly on later update and delete`, async () => {
    const initial = [makeEvent(`e1`), makeEvent(`e2`, { SportId: 2 })]
    const source = createSyncSource(initial)

    const view = createLiveQueryCollection({
      id: uid(`proj`),
      getKey: (r) => r._id,
      query: (q) =>
        q.from({ e: source.collection }).select(({ e }) => ({
          _id: e._id,
          SportId: e.SportId,
          IsBetBuilderEnabled: e.Settings.IsBetBuilderEnabled,
        })),
    })

    await view.preload()
    const received: Array<number> = []
    const sub = view.subscribeChanges((changes) => {
      received.push(changes.length)
    })
    cleanups.push(() => sub.unsubscribe())

    const enrichSpy = vi.spyOn(
      (source.collection as unknown as CollectionImpl<TestEvent, string>)
        ._state,
      `enrichChangeMessage`,
    )

    source.commit([
      {
        type: `update`,
        value: makeEvent(`e1`, {
          MarketsCount: 99,
          Score: `2-1`,
          Settings: {
            IsBetBuilderEnabled: false,
            EarlyPayout: true,
            VolatileFlag: 42,
          },
        }),
      },
    ])
    expect(enrichSpy).not.toHaveBeenCalled()
    expect(received).toEqual([])
    expect(view.get(`e1`)).toMatchObject({
      _id: `e1`,
      SportId: 1,
      IsBetBuilderEnabled: false,
    })

    const e1Updated = makeEvent(`e1`, {
      MarketsCount: 100,
      Settings: {
        IsBetBuilderEnabled: true,
        EarlyPayout: true,
        VolatileFlag: 43,
      },
    })
    source.commit([{ type: `update`, value: e1Updated }])
    expect(received).toEqual([1])
    expect(view.get(`e1`)).toMatchObject({
      _id: `e1`,
      SportId: 1,
      IsBetBuilderEnabled: true,
    })

    const e1VolatileAgain = makeEvent(`e1`, {
      MarketsCount: 101,
      Settings: {
        IsBetBuilderEnabled: true,
        EarlyPayout: false,
        VolatileFlag: 44,
      },
    })
    source.commit([{ type: `update`, value: e1VolatileAgain }])
    expect(received).toEqual([1])

    source.commit([{ type: `delete`, value: e1VolatileAgain }])
    expect(received).toEqual([1, 1])
    expect(view.get(`e1`)).toBeUndefined()
    expect(view.size).toBe(1)
  })

  it(`tracks where-only and orderBy-only fields so filter membership and top-K ordering stay exact`, async () => {
    const source = createSyncSource([
      makeEvent(`e1`, { IsLive: false, StartEventDate: 2000 }),
      makeEvent(`e2`, { IsLive: false, StartEventDate: 3000 }),
      makeEvent(`e3`, { IsLive: true, StartEventDate: 1000 }),
    ])

    const nextPrematch = createLiveQueryCollection({
      id: uid(`ordered`),
      getKey: (r) => r._id,
      query: (q) =>
        q
          .from({ e: source.collection })
          .where(({ e }) => eq(e.IsLive, false))
          .orderBy(({ e }) => e.StartEventDate, `asc`)
          .limit(1)
          .select(({ e }) => ({ _id: e._id })),
    })

    await nextPrematch.preload()
    expect(nextPrematch.toArray.map((r) => r._id)).toEqual([`e1`])

    const emissions: Array<number> = []
    const sub = nextPrematch.subscribeChanges((c) => emissions.push(c.length))
    cleanups.push(() => sub.unsubscribe())

    source.commit([
      {
        type: `update`,
        value: makeEvent(`e1`, {
          IsLive: false,
          StartEventDate: 2000,
          MarketsCount: 55,
        }),
      },
      {
        type: `update`,
        value: makeEvent(`e2`, {
          IsLive: false,
          StartEventDate: 3000,
          MarketsCount: 77,
        }),
      },
      {
        type: `update`,
        value: makeEvent(`e3`, {
          IsLive: true,
          StartEventDate: 1000,
          MarketsCount: 88,
        }),
      },
    ])
    expect(emissions).toEqual([])

    // Changing an orderBy-only field promotes e2 ahead of e1.
    source.commit([
      {
        type: `update`,
        value: makeEvent(`e2`, { IsLive: false, StartEventDate: 1500 }),
      },
    ])
    expect(nextPrematch.toArray.map((r) => r._id)).toEqual([`e2`])

    // Changing a where-only field (IsLive: true -> false) promotes e3 ahead of e2.
    source.commit([
      {
        type: `update`,
        value: makeEvent(`e3`, { IsLive: false, StartEventDate: 1000 }),
      },
    ])
    expect(nextPrematch.toArray.map((r) => r._id)).toEqual([`e3`])

    // Single-commit multi-write on one key (orderBy change followed by volatile change) still updates ordering.
    source.commit([
      {
        type: `update`,
        value: makeEvent(`e1`, {
          IsLive: false,
          StartEventDate: 500,
          MarketsCount: 56,
        }),
      },
      {
        type: `update`,
        value: makeEvent(`e1`, {
          IsLive: false,
          StartEventDate: 500,
          MarketsCount: 57,
        }),
      },
    ])
    expect(nextPrematch.toArray.map((r) => r._id)).toEqual([`e1`])
  })

  it(`handles nested-path prefix subsumption and length-prefixed path deduplication`, async () => {
    interface WeirdRow {
      _id: string
      Settings: { IsBetBuilderEnabled: boolean; EarlyPayout: boolean }
      'a\0b': { c: number }
      a: { 'b\0c': number }
      Volatile: number
    }

    const source = createSyncSource<WeirdRow>([
      {
        _id: `r1`,
        Settings: { IsBetBuilderEnabled: false, EarlyPayout: false },
        'a\0b': { c: 1 },
        a: { 'b\0c': 2 },
        Volatile: 0,
      },
    ])

    const view = createLiveQueryCollection({
      id: uid(`nested-dedup`),
      getKey: (r) => r._id,
      query: (q) =>
        q.from({ r: source.collection }).select(({ r }) => ({
          _id: r._id,
          Settings: r.Settings,
          IsBetBuilderEnabled: r.Settings.IsBetBuilderEnabled,
          first: r[`a\0b`].c,
          second: r.a[`b\0c`],
        })),
    })

    await view.preload()
    const emissions: Array<number> = []
    const sub = view.subscribeChanges((c) => emissions.push(c.length))
    cleanups.push(() => sub.unsubscribe())

    source.commit([
      {
        type: `update`,
        value: {
          _id: `r1`,
          Settings: { IsBetBuilderEnabled: false, EarlyPayout: false },
          'a\0b': { c: 1 },
          a: { 'b\0c': 2 },
          Volatile: 1,
        },
      },
    ])
    expect(emissions).toEqual([])

    // Changing sibling inside watched parent object Settings propagates (Settings subsumes child path).
    source.commit([
      {
        type: `update`,
        value: {
          _id: `r1`,
          Settings: { IsBetBuilderEnabled: false, EarlyPayout: true },
          'a\0b': { c: 1 },
          a: { 'b\0c': 2 },
          Volatile: 1,
        },
      },
    ])
    expect(view.get(`r1`)?.Settings.EarlyPayout).toBe(true)

    // Changing r.a['b\0c'] propagates despite null-byte similarity with r['a\0b'].c.
    source.commit([
      {
        type: `update`,
        value: {
          _id: `r1`,
          Settings: { IsBetBuilderEnabled: false, EarlyPayout: true },
          'a\0b': { c: 1 },
          a: { 'b\0c': 99 },
          Volatile: 1,
        },
      },
    ])
    expect(view.get(`r1`)?.second).toBe(99)
  })

  it(`tracks ConditionalSelect branches and default while suppressing unwatched updates`, async () => {
    const source = createSyncSource([
      makeEvent(`e1`, { IsLive: false, EventName: `Prematch`, Score: `0-0` }),
    ])

    const view = createLiveQueryCollection({
      id: uid(`cond-select`),
      getKey: (r) => r._id,
      query: (q) =>
        q.from({ e: source.collection }).select(({ e }) => ({
          _id: e._id,
          label: caseWhen(eq(e.IsLive, true), e.Score, e.EventName),
        })),
    })

    await view.preload()
    const emissions: Array<number> = []
    const sub = view.subscribeChanges((c) => emissions.push(c.length))
    cleanups.push(() => sub.unsubscribe())
    expect(view.get(`e1`)?.label).toBe(`Prematch`)

    source.commit([
      {
        type: `update`,
        value: makeEvent(`e1`, {
          IsLive: false,
          EventName: `Prematch`,
          Score: `0-0`,
          MarketsCount: 99,
        }),
      },
    ])
    expect(emissions).toEqual([])

    source.commit([
      {
        type: `update`,
        value: makeEvent(`e1`, {
          IsLive: true,
          EventName: `Prematch`,
          Score: `1-0`,
          MarketsCount: 99,
        }),
      },
    ])
    expect(view.get(`e1`)?.label).toBe(`1-0`)
  })

  it(`supports leftJoin presence checks (not(isUndefined(event)) and isNull(event)) while suppressing volatile updates`, async () => {
    const events = createSyncSource([
      makeEvent(`e1`, { IsLive: false, EventName: `A vs B` }),
    ])
    const cms = createCollection(
      localOnlyCollectionOptions({
        id: uid(`cms`),
        getKey: (r: { _id: string; EventId: string | null }) => r._id,
        initialData: [
          { _id: `m1`, EventId: `e1` },
          { _id: `m2`, EventId: `missing` },
        ],
      }),
    )
    cleanups.push(() => cms.cleanup({ dependents: true }))

    const joined = createLiveQueryCollection({
      id: uid(`cms-join`),
      getKey: (r) => r._id,
      query: (q) =>
        q
          .from({ item: cms })
          .leftJoin({ event: events.collection }, ({ item, event }) =>
            eq(item.EventId, event._id),
          )
          .where(({ event }) =>
            and(not(isUndefined(event)), not(isNull(event))),
          )
          .select(({ item, event }) => ({
            _id: item._id,
            IsLive: coalesce(eq(event.IsLive, true), false),
            EventName: event.EventName,
          })),
    })

    await joined.preload()
    expect(joined.toArray).toMatchObject([
      { _id: `m1`, IsLive: false, EventName: `A vs B` },
    ])

    const emissions: Array<number> = []
    const sub = joined.subscribeChanges((c) => emissions.push(c.length))
    cleanups.push(() => sub.unsubscribe())

    events.commit([
      {
        type: `update`,
        value: makeEvent(`e1`, {
          IsLive: false,
          EventName: `A vs B`,
          MarketsCount: 99,
        }),
      },
    ])
    expect(emissions).toEqual([])

    const liveEvent = makeEvent(`e1`, {
      IsLive: true,
      EventName: `A vs B`,
      MarketsCount: 100,
    })
    events.commit([{ type: `update`, value: liveEvent }])
    expect(joined.get(`m1`)?.IsLive).toBe(true)

    events.commit([{ type: `delete`, value: liveEvent }])
    expect(joined.size).toBe(0)

    events.commit([
      {
        type: `insert`,
        value: makeEvent(`e1`, { IsLive: false, EventName: `A vs B` }),
      },
    ])
    expect(joined.size).toBe(1)
  })

  it(`fails closed on IncludesSubquery so child correlation and parentFilter updates propagate`, async () => {
    const parents = createSyncSource([
      { _id: `p1`, minScore: 50 },
      { _id: `p2`, minScore: 50 },
    ])
    const children = createSyncSource([
      { _id: `c1`, parentId: `p1`, score: 40, label: `first` },
    ])

    const withChildren = createLiveQueryCollection({
      id: uid(`includes`),
      getKey: (r) => r._id,
      query: (q) =>
        q.from({ p: parents.collection }).select(({ p }) => ({
          _id: p._id,
          items: toArray(
            q
              .from({ c: children.collection })
              .where(({ c }) =>
                and(eq(c.parentId, p._id), gt(c.score, p.minScore)),
              )
              .select(({ c }) => ({ _id: c._id, label: c.label })),
          ),
        })),
    })

    await withChildren.preload()
    expect(withChildren.get(`p1`)?.items).toEqual([])
    expect(withChildren.get(`p2`)?.items).toEqual([])

    children.commit([
      {
        type: `update`,
        value: { _id: `c1`, parentId: `p1`, score: 80, label: `first` },
      },
    ])
    expect(withChildren.get(`p1`)?.items).toMatchObject([
      { _id: `c1`, label: `first` },
    ])

    children.commit([
      {
        type: `update`,
        value: { _id: `c1`, parentId: `p2`, score: 80, label: `first` },
      },
    ])
    expect(withChildren.get(`p1`)?.items).toEqual([])
    expect(withChildren.get(`p2`)?.items).toMatchObject([
      { _id: `c1`, label: `first` },
    ])
  })

  it(`fails closed when query omits select, spreads whole alias, or uses fn.where / fn.select`, async () => {
    const source = createSyncSource([makeEvent(`e1`, { MarketsCount: 10 })])

    const noSelect = createLiveQueryCollection({
      id: uid(`no-select`),
      getKey: (r) => r._id,
      query: (q) => q.from({ e: source.collection }),
    })

    const spreadSelect = createLiveQueryCollection({
      id: uid(`spread`),
      getKey: (r) => r._id,
      query: (q) =>
        q.from({ e: source.collection }).select(({ e }) => ({ ...e })),
    })

    const fnWhere = createLiveQueryCollection({
      id: uid(`fn-where`),
      getKey: (r) => r._id,
      query: (q) =>
        q
          .from({ e: source.collection })
          .fn.where(({ e }) => e.MarketsCount > 15)
          .select(({ e }) => ({ _id: e._id })),
    })

    const fnSelect = createLiveQueryCollection({
      id: uid(`fn-select`),
      getKey: (r) => r._id,
      query: (q) =>
        q.from({ e: source.collection }).fn.select(({ e }) => ({
          _id: e._id,
          doubleMarkets: e.MarketsCount * 2,
        })),
    })

    await Promise.all([
      noSelect.preload(),
      spreadSelect.preload(),
      fnWhere.preload(),
      fnSelect.preload(),
    ])
    expect(fnWhere.size).toBe(0)
    expect(fnSelect.get(`e1`)?.doubleMarkets).toBe(20)

    source.commit([
      { type: `update`, value: makeEvent(`e1`, { MarketsCount: 25 }) },
    ])

    expect(noSelect.get(`e1`)?.MarketsCount).toBe(25)
    expect(spreadSelect.get(`e1`)?.MarketsCount).toBe(25)
    expect(fnWhere.size).toBe(1)
    expect(fnSelect.get(`e1`)?.doubleMarkets).toBe(50)
  })

  it(`handles self-joins independently per alias bindingId`, async () => {
    const source = createSyncSource([
      makeEvent(`e1`, { SportId: 1, StartEventDate: 1000, MarketsCount: 10 }),
      makeEvent(`e2`, { SportId: 1, StartEventDate: 2000, MarketsCount: 20 }),
    ])

    const selfJoined = createLiveQueryCollection({
      id: uid(`self-join`),
      getKey: (r) => `${r.aId}:${r.bId}`,
      query: (q) =>
        q
          .from({ a: source.collection })
          .innerJoin({ b: source.collection }, ({ a, b }) =>
            eq(a.SportId, b.SportId),
          )
          .where(({ a, b }) => and(eq(a._id, `e1`), eq(b._id, `e2`)))
          .select(({ a, b }) => ({
            aId: a._id,
            bId: b._id,
            aStart: a.StartEventDate,
            bName: b.EventName,
          })),
    })

    await selfJoined.preload()
    expect(selfJoined.get(`e1:e2`)).toMatchObject({
      aId: `e1`,
      bId: `e2`,
      aStart: 1000,
      bName: `Match e2`,
    })

    const emissions: Array<number> = []
    const sub = selfJoined.subscribeChanges((c) => emissions.push(c.length))
    cleanups.push(() => sub.unsubscribe())

    source.commit([
      {
        type: `update`,
        value: makeEvent(`e1`, {
          SportId: 1,
          StartEventDate: 1000,
          EventName: `Ignored`,
        }),
      },
      {
        type: `update`,
        value: makeEvent(`e2`, {
          SportId: 1,
          StartEventDate: 9999,
          EventName: `Match e2`,
        }),
      },
    ])
    expect(emissions).toEqual([])

    source.commit([
      {
        type: `update`,
        value: makeEvent(`e1`, {
          SportId: 1,
          StartEventDate: 1234,
          EventName: `Ignored`,
        }),
      },
    ])
    expect(selfJoined.get(`e1:e2`)?.aStart).toBe(1234)
  })
})

describe(`CollectionChangesManager union watched-path dispatch`, () => {
  it(`wakes subscriber watching $hasPendingWrites on optimistic mutation`, async () => {
    const src = createProbeSource<ProbeRow>(
      [{ id: `1`, name: `A`, odds: 1.5 }],
      { onUpdate: () => Promise.resolve() },
    )
    const q = createLiveQueryCollection({
      id: uid(`opt-pending`),
      getKey: (r) => r.id,
      query: (qb) =>
        qb.from({ e: src.collection }).select(({ e }) => ({
          id: e.id,
          name: e.name,
          pending: e.$hasPendingWrites,
        })),
    })
    await q.preload()
    const seen: Array<Array<{ type: string; pending: boolean }>> = []
    const sub = q.subscribeChanges((c) =>
      seen.push(c.map((x) => ({ type: x.type, pending: x.value.pending }))),
    )
    cleanups.push(() => sub.unsubscribe())
    expect(q.get(`1`)?.pending).toBe(false)

    let resolveMutation!: () => void
    const tx = createTransaction({
      autoCommit: false,
      mutationFn: () =>
        new Promise<void>((r) => {
          resolveMutation = r
        }),
    })
    tx.mutate(() => {
      src.collection.update(`1`, (draft) => {
        draft.odds = 2.0
      })
    })
    expect(q.get(`1`)?.pending).toBe(true)
    expect(seen).toHaveLength(1)

    const commitPromise = tx.commit()
    resolveMutation()
    await commitPromise
    expect(q.get(`1`)?.pending).toBe(false)
    expect(seen).toHaveLength(2)
  })

  it(`wakes subscriber watching $origin on optimistic mutation`, async () => {
    const src = createProbeSource<ProbeRow>(
      [{ id: `1`, name: `A`, odds: 1.5 }],
      { onUpdate: () => Promise.resolve() },
    )
    const q = createLiveQueryCollection({
      id: uid(`opt-origin`),
      getKey: (r) => r.id,
      query: (qb) =>
        qb.from({ e: src.collection }).select(({ e }) => ({
          id: e.id,
          origin: e.$origin,
        })),
    })
    await q.preload()
    const seen: Array<Array<string>> = []
    const sub = q.subscribeChanges((c) =>
      seen.push(c.map((x) => x.value.origin)),
    )
    cleanups.push(() => sub.unsubscribe())
    expect(q.get(`1`)?.origin).toBe(`remote`)

    let resolveMutation!: () => void
    const tx = createTransaction({
      autoCommit: false,
      mutationFn: () =>
        new Promise<void>((r) => {
          resolveMutation = r
        }),
    })
    tx.mutate(() => {
      src.collection.update(`1`, (draft) => {
        draft.odds = 2.0
      })
    })
    expect(q.get(`1`)?.origin).toBe(`local`)
    expect(seen).toHaveLength(1)

    const commitPromise = tx.commit()
    resolveMutation()
    await commitPromise
  })

  it(`disables pre-enrichment fast path when a nested path starts with a virtual prop name`, () => {
    const src = createProbeSource<ProbeRow>(
      [{ id: `1`, name: `A`, odds: 1.5 }],
      { onUpdate: () => Promise.resolve() },
    )
    const enrichSpy = vi.spyOn(src.collection._state, `enrichChangeMessage`)

    const received: Array<number> = []
    const sub = src.collection.subscribeChanges(
      (changes) => {
        received.push(changes.length)
      },
      {
        includeInitialState: false,
        watchedPaths: {
          flatKeys: [`id`],
          nestedPaths: [[`$hasPendingWrites`, `nested`]],
        },
        canSkipBatch: () => true,
      },
    )
    cleanups.push(() => sub.unsubscribe())
    enrichSpy.mockClear()

    src.commit([{ type: `update`, value: { id: `1`, name: `A`, odds: 2.0 } }])
    // watchesVirtualProp must be true for nestedPaths starting with $hasPendingWrites,
    // so enrichment runs rather than taking the pre-enrichment fast path.
    expect(enrichSpy).toHaveBeenCalledTimes(1)
    expect(received).toEqual([])
  })

  it(`skips virtual-prop enrichment on optimistic mutation when no subscriber watches virtual props or mutated field`, async () => {
    const src = createProbeSource<ProbeRow>(
      [{ id: `1`, name: `A`, odds: 1.5 }],
      { onUpdate: () => Promise.resolve() },
    )
    const q = createLiveQueryCollection({
      id: uid(`opt-skip`),
      getKey: (r) => r.id,
      query: (qb) =>
        qb
          .from({ e: src.collection })
          .select(({ e }) => ({ id: e.id, name: e.name })),
    })
    await q.preload()
    const seen: Array<number> = []
    const sub = q.subscribeChanges((c) => seen.push(c.length))
    cleanups.push(() => sub.unsubscribe())

    const enrichSpy = vi.spyOn(src.collection._state, `enrichChangeMessage`)

    let resolveMutation!: () => void
    const tx = createTransaction({
      autoCommit: false,
      mutationFn: () =>
        new Promise<void>((r) => {
          resolveMutation = r
        }),
    })
    tx.mutate(() => {
      src.collection.update(`1`, (draft) => {
        draft.odds = 2.5
      })
    })
    expect(enrichSpy).not.toHaveBeenCalled()
    expect(seen).toHaveLength(0)

    const commitPromise = tx.commit()
    resolveMutation()
    await commitPromise
    expect(enrichSpy).not.toHaveBeenCalled()
    expect(seen).toHaveLength(0)
  })

  it(`wakes virtual-prop watcher while keeping non-virtual watcher quiet`, async () => {
    const src = createProbeSource<ProbeRow>(
      [{ id: `1`, name: `A`, odds: 1.5 }],
      { onUpdate: () => Promise.resolve() },
    )
    const qPending = createLiveQueryCollection({
      id: uid(`mix-pending`),
      getKey: (r) => r.id,
      query: (qb) =>
        qb
          .from({ e: src.collection })
          .select(({ e }) => ({ id: e.id, pending: e.$hasPendingWrites })),
    })
    const qName = createLiveQueryCollection({
      id: uid(`mix-name`),
      getKey: (r) => r.id,
      query: (qb) =>
        qb
          .from({ e: src.collection })
          .select(({ e }) => ({ id: e.id, name: e.name })),
    })
    await Promise.all([qPending.preload(), qName.preload()])
    const nameSeen: Array<number> = []
    const pendingSeen: Array<number> = []
    const s1 = qPending.subscribeChanges((c) => pendingSeen.push(c.length))
    const s2 = qName.subscribeChanges((c) => nameSeen.push(c.length))
    cleanups.push(
      () => s1.unsubscribe(),
      () => s2.unsubscribe(),
    )

    let resolveMutation!: () => void
    const tx = createTransaction({
      autoCommit: false,
      mutationFn: () =>
        new Promise<void>((r) => {
          resolveMutation = r
        }),
    })
    tx.mutate(() => {
      src.collection.update(`1`, (draft) => {
        draft.odds = 3.0
      })
    })
    expect(qPending.get(`1`)?.pending).toBe(true)
    expect(pendingSeen).toHaveLength(1)
    expect(nameSeen).toHaveLength(0)

    const cp = tx.commit()
    resolveMutation()
    await cp
    expect(qPending.get(`1`)?.pending).toBe(false)
    expect(pendingSeen).toHaveLength(2)
    expect(nameSeen).toHaveLength(0)
  })

  it(`enters and exits where($hasPendingWrites === true) on optimistic mutation`, async () => {
    const src = createProbeSource<ProbeRow>(
      [{ id: `1`, name: `A`, odds: 1.5 }],
      { onUpdate: () => Promise.resolve() },
    )
    const q = createLiveQueryCollection({
      id: uid(`opt-where-pending`),
      getKey: (r) => r.id,
      query: (qb) =>
        qb
          .from({ e: src.collection })
          .where(({ e }) => eq(e.$hasPendingWrites, true))
          .select(({ e }) => ({ id: e.id, name: e.name })),
    })
    await q.preload()
    const sub = q.subscribeChanges(() => {})
    cleanups.push(() => sub.unsubscribe())
    expect(q.size).toBe(0)

    let resolveMutation!: () => void
    const tx = createTransaction({
      autoCommit: false,
      mutationFn: () =>
        new Promise<void>((r) => {
          resolveMutation = r
        }),
    })
    tx.mutate(() => {
      src.collection.update(`1`, (draft) => {
        draft.odds = 2.0
      })
    })
    expect(q.size).toBe(1)
    expect(q.get(`1`)?.name).toBe(`A`)

    const cp = tx.commit()
    resolveMutation()
    await cp
    expect(q.size).toBe(0)
  })

  it(`routes union-watched updates across mixed watched and unwatched subscribers as subscriptions come and go`, async () => {
    const src = createProbeSource<ProbeRow>([
      { id: `1`, name: `A`, odds: 1.5, sportId: 1, active: false },
    ])

    const sportView = createLiveQueryCollection({
      id: uid(`union-sport`),
      getKey: (r) => r.id,
      query: (qb) =>
        qb
          .from({ e: src.collection })
          .select(({ e }) => ({ id: e.id, sportId: e.sportId })),
    })
    const activeView = createLiveQueryCollection({
      id: uid(`union-active`),
      getKey: (r) => r.id,
      query: (qb) =>
        qb
          .from({ e: src.collection })
          .select(({ e }) => ({ id: e.id, active: e.active })),
    })

    await Promise.all([sportView.preload(), activeView.preload()])
    const sportEmissions: Array<number> = []
    const activeEmissions: Array<number> = []
    const s1 = sportView.subscribeChanges((c) => sportEmissions.push(c.length))
    const s2 = activeView.subscribeChanges((c) =>
      activeEmissions.push(c.length),
    )
    cleanups.push(
      () => s1.unsubscribe(),
      () => s2.unsubscribe(),
    )

    const enrichSpy = vi.spyOn(src.collection._state, `enrichChangeMessage`)

    // Unwatched field skips both subscribers and virtual-prop enrichment.
    src.commit([
      {
        type: `update`,
        value: { id: `1`, name: `A`, odds: 2.0, sportId: 1, active: false },
      },
    ])
    expect(enrichSpy).not.toHaveBeenCalled()
    expect(sportEmissions).toEqual([])
    expect(activeEmissions).toEqual([])

    // Updating active wakes activeView while sportView stays quiet.
    src.commit([
      {
        type: `update`,
        value: { id: `1`, name: `A`, odds: 2.0, sportId: 1, active: true },
      },
    ])
    expect(sportEmissions).toEqual([])
    expect(activeEmissions).toEqual([1])

    // Direct subscribeChanges adds an unwatched subscriber and receives volatile updates.
    const rawSeen: Array<Array<number>> = []
    const rawSub = src.collection.subscribeChanges((c) =>
      rawSeen.push(c.map((x) => x.value.odds)),
    )
    src.commit([
      {
        type: `update`,
        value: { id: `1`, name: `A`, odds: 3.0, sportId: 1, active: true },
      },
    ])
    expect(rawSeen).toEqual([[3.0]])
    expect(sportEmissions).toEqual([])
    expect(activeEmissions).toEqual([1])

    // Removing direct subscriber restores the all-watched fast path.
    rawSub.unsubscribe()
    enrichSpy.mockClear()
    src.commit([
      {
        type: `update`,
        value: { id: `1`, name: `A`, odds: 4.0, sportId: 1, active: true },
      },
    ])
    expect(enrichSpy).not.toHaveBeenCalled()

    // Adding an unwatched full-row live query receives volatile updates while watched views stay quiet.
    const fullView = createLiveQueryCollection({
      id: uid(`union-full`),
      getKey: (r) => r.id,
      query: (qb) => qb.from({ e: src.collection }),
    })
    await fullView.preload()
    const fullEmissions: Array<number> = []
    const s3 = fullView.subscribeChanges((c) => fullEmissions.push(c.length))
    src.commit([
      {
        type: `update`,
        value: { id: `1`, name: `A`, odds: 5.0, sportId: 1, active: true },
      },
    ])
    expect(fullEmissions).toEqual([1])
    expect(fullView.get(`1`)?.odds).toBe(5.0)
    expect(sportEmissions).toEqual([])

    s3.unsubscribe()
    await fullView.cleanup()
    src.commit([
      {
        type: `update`,
        value: { id: `1`, name: `A`, odds: 5.0, sportId: 2, active: true },
      },
    ])
    expect(sportEmissions).toEqual([1])
    expect(sportView.get(`1`)?.sportId).toBe(2)
  })

  it(`handles re-entrancy: unsubscribing sibling and re-entrant subscribe/commit during publish`, async () => {
    const src = createProbeSource<ProbeRow>([{ id: `1`, name: `A`, odds: 1.5 }])
    const q1 = createLiveQueryCollection({
      id: uid(`reent-1`),
      getKey: (r) => r.id,
      query: (qb) =>
        qb
          .from({ e: src.collection })
          .select(({ e }) => ({ id: e.id, name: e.name })),
    })
    const q2 = createLiveQueryCollection({
      id: uid(`reent-2`),
      getKey: (r) => r.id,
      query: (qb) =>
        qb
          .from({ e: src.collection })
          .select(({ e }) => ({ id: e.id, name: e.name })),
    })
    await Promise.all([q1.preload(), q2.preload()])

    const events: Array<[string, string | number]> = []
    let rawSub: { unsubscribe: () => void } | undefined
    let unsubscribeSecond: (() => void) | undefined
    const s1 = q1.subscribeChanges((c) => {
      events.push([`q1`, c[0]!.value.name])
      if (c[0]!.value.name === `B`) {
        unsubscribeSecond?.()
        rawSub = src.collection.subscribeChanges((rc) =>
          events.push([`raw`, rc[0]!.value.odds]),
        )
      }
    })
    const s2 = q2.subscribeChanges((c) => {
      events.push([`q2`, c[0]!.value.name])
    })
    unsubscribeSecond = () => {
      s2.unsubscribe()
      unsubscribeSecond = undefined
    }
    cleanups.push(
      () => s1.unsubscribe(),
      () => rawSub?.unsubscribe(),
    )

    src.commit([{ type: `update`, value: { id: `1`, name: `B`, odds: 1.5 } }])
    src.commit([{ type: `update`, value: { id: `1`, name: `B`, odds: 9.9 } }])
    expect(events.some(([who, val]) => who === `raw` && val === 9.9)).toBe(true)

    // Direct source subscriber unsubscribing sibling and committing synchronously during publish.
    const src2 = createProbeSource<ProbeRow>([{ id: `1`, name: `A`, odds: 1 }])
    const log: Array<Array<string | number>> = []
    let subB: { unsubscribe: () => void } | undefined
    const subA = src2.collection.subscribeChanges((c) => {
      log.push([`A`, c[0]!.value.name, c[0]!.value.odds])
      if (c[0]!.value.name === `X`) {
        subB?.unsubscribe()
        subB = undefined
        src2.commit([
          { type: `update`, value: { id: `1`, name: `Y`, odds: 2 } },
        ])
      }
    })
    subB = src2.collection.subscribeChanges((c) => {
      log.push([`B`, c[0]!.value.name])
    })
    cleanups.push(() => subA.unsubscribe())

    src2.commit([{ type: `update`, value: { id: `1`, name: `X`, odds: 1 } }])
    expect(log).toEqual([
      [`A`, `X`, 1],
      [`A`, `Y`, 2],
    ])
  })

  it(`preserves layout-only listener notifications when rawEvents is empty`, async () => {
    const src = createProbeSource<ProbeRow>(
      [
        { id: `1`, name: `A`, odds: 1 },
        { id: `2`, name: `B`, odds: 2 },
      ],
      { compare: (a: ProbeRow, b: ProbeRow) => a.odds - b.odds },
    )
    const q = createLiveQueryCollection({
      id: uid(`layout-q`),
      getKey: (r) => r.id,
      query: (qb) =>
        qb
          .from({ e: src.collection })
          .select(({ e }) => ({ id: e.id, name: e.name })),
    })
    await q.preload()
    const qSeen: Array<number> = []
    const qSub = q.subscribeChanges((c) => qSeen.push(c.length))
    cleanups.push(() => qSub.unsubscribe())

    let layoutCalls = 0
    const unsubLayout = src.collection._subscribeLayoutChanges(() => {
      layoutCalls++
    })
    cleanups.push(unsubLayout)

    // Reorder via unwatched field: rawEvents.length > 0 && layoutChanged === true.
    src.commit([{ type: `update`, value: { id: `1`, name: `A`, odds: 10 } }])
    expect(qSeen).toHaveLength(0)
    expect(layoutCalls).toBe(0)

    // Pure layout-only publication: rawEvents.length === 0 && layoutChanged === true.
    getChangesManager(src.collection).emitEvents([], false, true)
    expect(layoutCalls).toBe(1)
  })

  it(`handles lazy leftJoin on eager collection for demanded and undemanded keys`, async () => {
    const items = createProbeSource<{ id: string; eventId: string }>([
      { id: `i1`, eventId: `e1` },
    ])
    const events = createProbeSource<ProbeRow>([
      { id: `e1`, name: `Match 1`, odds: 1.5, sportId: 1 },
      { id: `e2`, name: `Match 2`, odds: 2.0, sportId: 1 },
    ])
    events.collection.createIndex((r) => r.id, { indexType: BTreeIndex })

    const q = createLiveQueryCollection({
      id: uid(`lazy-join`),
      getKey: (r) => r.id,
      query: (qb) =>
        qb
          .from({ item: items.collection })
          .leftJoin({ event: events.collection }, ({ item, event }) =>
            eq(item.eventId, event.id),
          )
          .select(({ item, event }) => ({ id: item.id, name: event.name })),
    })
    await q.preload()
    const seen: Array<Array<[string, string | number, string | undefined]>> = []
    const sub = q.subscribeChanges((c) =>
      seen.push(c.map((x) => [x.type, x.key, x.value.name])),
    )
    cleanups.push(() => sub.unsubscribe())
    expect(q.get(`i1`)?.name).toBe(`Match 1`)

    const enrichSpy = vi.spyOn(events.collection._state, `enrichChangeMessage`)

    // Demanded key e1 volatile update skips enrichment.
    events.commit([
      {
        type: `update`,
        value: { id: `e1`, name: `Match 1`, odds: 1.8, sportId: 1 },
      },
    ])
    expect(enrichSpy).not.toHaveBeenCalled()
    expect(seen).toHaveLength(0)

    // Undemanded key e2 volatile update skips enrichment.
    events.commit([
      {
        type: `update`,
        value: { id: `e2`, name: `Match 2`, odds: 2.5, sportId: 1 },
      },
    ])
    expect(enrichSpy).not.toHaveBeenCalled()
    expect(seen).toHaveLength(0)

    // Later demand for e2 joins cleanly.
    items.commit([{ type: `insert`, value: { id: `i2`, eventId: `e2` } }])
    expect(q.get(`i2`)?.name).toBe(`Match 2`)

    // Watched updates on e2 and e1 propagate.
    events.commit([
      {
        type: `update`,
        value: { id: `e2`, name: `Match 2 Updated`, odds: 2.5, sportId: 1 },
      },
    ])
    expect(q.get(`i2`)?.name).toBe(`Match 2 Updated`)

    events.commit([
      {
        type: `update`,
        value: { id: `e1`, name: `Match 1 Updated`, odds: 1.8, sportId: 1 },
      },
    ])
    expect(q.get(`i1`)?.name).toBe(`Match 1 Updated`)
  })

  it(`handles lazy leftJoin with where on joined source after skipped volatile updates`, async () => {
    const items = createProbeSource<{ id: string; eventId: string }>([
      { id: `i1`, eventId: `e1` },
      { id: `i2`, eventId: `e2` },
    ])
    const events = createProbeSource<ProbeRow>([
      { id: `e1`, name: `M1`, active: true, odds: 1.5 },
      { id: `e2`, name: `M2`, active: false, odds: 2.0 },
    ])
    events.collection.createIndex((r) => r.id, { indexType: BTreeIndex })

    const q = createLiveQueryCollection({
      id: uid(`lazy-where`),
      getKey: (r) => r.id,
      query: (qb) =>
        qb
          .from({ item: items.collection })
          .leftJoin({ event: events.collection }, ({ item, event }) =>
            eq(item.eventId, event.id),
          )
          .where(({ event }) => eq(event.active, true))
          .select(({ item, event }) => ({ id: item.id, name: event.name })),
    })
    await q.preload()
    const sub = q.subscribeChanges(() => {})
    cleanups.push(() => sub.unsubscribe())
    expect(q.size).toBe(1)
    expect(q.get(`i1`)?.name).toBe(`M1`)

    events.commit([
      {
        type: `update`,
        value: { id: `e2`, name: `M2`, active: false, odds: 3.0 },
      },
    ])
    expect(q.size).toBe(1)

    events.commit([
      {
        type: `update`,
        value: { id: `e2`, name: `M2`, active: true, odds: 3.0 },
      },
    ])
    expect(q.size).toBe(2)
    expect(q.get(`i2`)?.name).toBe(`M2`)
  })

  it(`preserves consistency across truncate resyncs after skipped volatile updates`, async () => {
    const items = createProbeSource<{ id: string; eventId: string }>([
      { id: `i1`, eventId: `e1` },
    ])
    const events = createProbeSource<ProbeRow>([
      { id: `e1`, name: `M1`, odds: 1.5 },
      { id: `e2`, name: `M2`, odds: 2.0 },
    ])
    events.collection.createIndex((r) => r.id, { indexType: BTreeIndex })

    const qDirect = createLiveQueryCollection({
      id: uid(`trunc-direct`),
      getKey: (r) => r.id,
      query: (qb) =>
        qb
          .from({ e: events.collection })
          .select(({ e }) => ({ id: e.id, name: e.name })),
    })
    const qJoin = createLiveQueryCollection({
      id: uid(`trunc-join`),
      getKey: (r) => r.id,
      query: (qb) =>
        qb
          .from({ item: items.collection })
          .leftJoin({ event: events.collection }, ({ item, event }) =>
            eq(item.eventId, event.id),
          )
          .select(({ item, event }) => ({ id: item.id, name: event.name })),
    })
    await Promise.all([qDirect.preload(), qJoin.preload()])
    const s1 = qDirect.subscribeChanges(() => {})
    const s2 = qJoin.subscribeChanges(() => {})
    cleanups.push(
      () => s1.unsubscribe(),
      () => s2.unsubscribe(),
    )

    events.commit([
      { type: `update`, value: { id: `e1`, name: `M1`, odds: 9.9 } },
    ])
    expect(qDirect.get(`e1`)?.name).toBe(`M1`)
    expect(qJoin.get(`i1`)?.name).toBe(`M1`)

    events.resync([
      { id: `e1`, name: `M1-NEW`, odds: 9.9 },
      { id: `e3`, name: `M3`, odds: 3.0 },
    ])
    expect(qDirect.get(`e1`)?.name).toBe(`M1-NEW`)
    expect(qDirect.get(`e2`)).toBeUndefined()
    expect(qDirect.get(`e3`)?.name).toBe(`M3`)
    expect(qJoin.get(`i1`)?.name).toBe(`M1-NEW`)

    events.resync([
      { id: `e1`, name: `M1-NEW`, odds: 1.5 },
      { id: `e3`, name: `M3`, odds: 3.1 },
    ])
    expect(qDirect.get(`e1`)?.name).toBe(`M1-NEW`)
    expect(qJoin.get(`i1`)?.name).toBe(`M1-NEW`)

    events.resync([{ id: `e3`, name: `M3`, odds: 3.1 }])
    expect(qDirect.get(`e1`)).toBeUndefined()
    expect(qDirect.get(`e3`)?.name).toBe(`M3`)
    expect(qJoin.get(`i1`)?.name).toBeUndefined()

    events.commit([
      { type: `insert`, value: { id: `e1`, name: `M1-BACK`, odds: 1.1 } },
    ])
    expect(qDirect.get(`e1`)?.name).toBe(`M1-BACK`)
    expect(qJoin.get(`i1`)?.name).toBe(`M1-BACK`)
  })

  it(`handles mixed and multi-event-per-key batches including deferred publications`, async () => {
    const src = createProbeSource<ProbeRow>([
      { id: `k1`, name: `A`, odds: 1 },
      { id: `k3`, name: `C`, odds: 1 },
    ])
    const q = createLiveQueryCollection({
      id: uid(`mixed-batch`),
      getKey: (r) => r.id,
      query: (qb) =>
        qb
          .from({ e: src.collection })
          .select(({ e }) => ({ id: e.id, name: e.name })),
    })
    await q.preload()
    const emissions: Array<Array<[string, string | number, string]>> = []
    const sub = q.subscribeChanges(
      (c) => emissions.push(c.map((x) => [x.type, x.key, x.value.name])),
      { includeInitialState: false },
    )
    cleanups.push(() => sub.unsubscribe())

    // [update(k1, unchanged), insert(k2)]
    src.commit([
      { type: `update`, value: { id: `k1`, name: `A`, odds: 2 } },
      { type: `insert`, value: { id: `k2`, name: `B`, odds: 1 } },
    ])
    expect(q.get(`k2`)?.name).toBe(`B`)
    expect(q.get(`k1`)?.name).toBe(`A`)
    expect(emissions.at(-1)).toEqual([[`insert`, `k2`, `B`]])

    // Deferred publication: [insert(k4, v1), update(k4, v1->v2 unchanged)]
    const def1 = src.collection._deferPublication()
    src.commit([{ type: `insert`, value: { id: `k4`, name: `D`, odds: 1 } }])
    src.commit([{ type: `update`, value: { id: `k4`, name: `D`, odds: 2 } }])
    def1.publish()
    expect(q.get(`k4`)?.name).toBe(`D`)
    expect(emissions.at(-1)).toEqual([[`insert`, `k4`, `D`]])

    // Deferred publication: [update(k3, unchanged), delete(k3)]
    const def2 = src.collection._deferPublication()
    src.commit([{ type: `update`, value: { id: `k3`, name: `C`, odds: 2 } }])
    src.commit([{ type: `delete`, key: `k3` }])
    def2.publish()
    expect(q.get(`k3`)).toBeUndefined()
    expect(emissions.at(-1)).toEqual([[`delete`, `k3`, `C`]])

    // Deferred publication: [update(k1, unchanged), update(k1, changed)]
    const def3 = src.collection._deferPublication()
    src.commit([{ type: `update`, value: { id: `k1`, name: `A`, odds: 3 } }])
    src.commit([{ type: `update`, value: { id: `k1`, name: `A2`, odds: 3 } }])
    def3.publish()
    expect(q.get(`k1`)?.name).toBe(`A2`)

    // Deferred publication: [update(k1, changed), update(k1, unchanged)]
    const def4 = src.collection._deferPublication()
    src.commit([{ type: `update`, value: { id: `k1`, name: `A3`, odds: 3 } }])
    src.commit([{ type: `update`, value: { id: `k1`, name: `A3`, odds: 4 } }])
    def4.publish()
    expect(q.get(`k1`)?.name).toBe(`A3`)
  })

  it(`does not skip update events whose previousValue is undefined`, async () => {
    const src = createProbeSource<ProbeRow>([{ id: `1`, name: `A`, odds: 1 }])
    const q = createLiveQueryCollection({
      id: uid(`undef-prev`),
      getKey: (r) => r.id,
      query: (qb) =>
        qb
          .from({ e: src.collection })
          .select(({ e }) => ({ id: e.id, name: e.name })),
    })
    await q.preload()
    const seen: Array<Array<string>> = []
    const sub = q.subscribeChanges((c) => seen.push(c.map((x) => x.value.name)))
    cleanups.push(() => sub.unsubscribe())

    // All-watched fast path
    getChangesManager(src.collection).emitEvents([
      {
        type: `update`,
        key: `1`,
        value: { id: `1`, name: `CHANGED`, odds: 1 },
        previousValue: undefined,
      },
    ])
    expect(q.get(`1`)?.name).toBe(`CHANGED`)
    expect(seen).toEqual([[`CHANGED`]])

    // Mixed watched + unwatched path
    const rawSub = src.collection.subscribeChanges(() => {})
    cleanups.push(() => rawSub.unsubscribe())
    getChangesManager(src.collection).emitEvents([
      {
        type: `update`,
        key: `1`,
        value: { id: `1`, name: `CHANGED2`, odds: 1 },
        previousValue: undefined,
      },
    ])
    expect(q.get(`1`)?.name).toBe(`CHANGED2`)
    expect(seen).toEqual([[`CHANGED`], [`CHANGED2`]])
  })

  it(`handles empty watchedPaths (constant select) alone and combined with another watched subscriber`, async () => {
    const src = createProbeSource<ProbeRow>([{ id: `1`, name: `A`, odds: 1 }])
    const qConst = createLiveQueryCollection({
      id: uid(`const-only`),
      query: (qb) => qb.from({ e: src.collection }).select(() => ({ ok: 1 })),
    })
    await qConst.preload()
    const constSub = [
      ...getChangesManager(src.collection).changeSubscriptions,
    ][0]!
    expect(constSub.watchedPaths).toEqual({ flatKeys: [], nestedPaths: [] })

    const constSeen: Array<Array<[string, string]>> = []
    const s1 = qConst.subscribeChanges(
      (c) => constSeen.push(c.map((x) => [x.type, String(x.key)])),
      { includeInitialState: false },
    )
    cleanups.push(() => s1.unsubscribe())
    expect(qConst.get(`1`)?.ok).toBe(1)

    const enrichSpy = vi.spyOn(src.collection._state, `enrichChangeMessage`)

    src.commit([{ type: `update`, value: { id: `1`, name: `B`, odds: 2 } }])
    expect(enrichSpy).not.toHaveBeenCalled()
    expect(constSeen).toEqual([])

    // Insert and delete still propagate.
    src.commit([{ type: `insert`, value: { id: `2`, name: `C`, odds: 3 } }])
    expect(qConst.get(`2`)?.ok).toBe(1)
    expect(constSeen).toEqual([[[`insert`, `2`]]])

    src.commit([{ type: `delete`, key: `2` }])
    expect(qConst.get(`2`)).toBeUndefined()
    expect(constSeen).toHaveLength(2)

    const qName = createLiveQueryCollection({
      id: uid(`const-plus-name`),
      getKey: (r) => r.id,
      query: (qb) =>
        qb
          .from({ e: src.collection })
          .select(({ e }) => ({ id: e.id, name: e.name })),
    })
    await qName.preload()
    const nameSeen: Array<Array<string>> = []
    const s2 = qName.subscribeChanges((c) =>
      nameSeen.push(c.map((x) => x.value.name)),
    )
    cleanups.push(() => s2.unsubscribe())

    enrichSpy.mockClear()
    src.commit([{ type: `update`, value: { id: `1`, name: `B`, odds: 99 } }])
    expect(enrichSpy).not.toHaveBeenCalled()
    expect(nameSeen).toHaveLength(0)
    expect(constSeen).toHaveLength(2)

    src.commit([{ type: `update`, value: { id: `1`, name: `B2`, odds: 99 } }])
    expect(nameSeen).toEqual([[`B2`]])
    expect(constSeen).toHaveLength(2)
  })

  it(`handles orderBy + limit windowed subscription with volatile and watched updates`, async () => {
    const src = createProbeSource<ProbeRow>([
      { id: `1`, rank: 1, name: `A`, odds: 1 },
      { id: `2`, rank: 2, name: `B`, odds: 1 },
      { id: `3`, rank: 3, name: `C`, odds: 1 },
      { id: `4`, rank: 4, name: `D`, odds: 1 },
    ])
    src.collection.createIndex((r) => r.rank, { indexType: BTreeIndex })

    const q = createLiveQueryCollection({
      id: uid(`ordered-limit`),
      getKey: (r) => r.id,
      query: (qb) =>
        qb
          .from({ e: src.collection })
          .orderBy(({ e }) => e.rank, `asc`)
          .limit(2)
          .select(({ e }) => ({ id: e.id, rank: e.rank, name: e.name })),
    })
    await q.preload()
    const seen: Array<number> = []
    const sub = q.subscribeChanges((c) => seen.push(c.length))
    cleanups.push(() => sub.unsubscribe())
    expect([...q.keys()]).toEqual([`1`, `2`])

    const enrichSpy = vi.spyOn(src.collection._state, `enrichChangeMessage`)

    // In-window volatile update skipped.
    src.commit([
      { type: `update`, value: { id: `1`, rank: 1, name: `A`, odds: 9 } },
    ])
    expect(enrichSpy).not.toHaveBeenCalled()
    expect(seen).toHaveLength(0)

    // Out-of-window volatile update skipped.
    src.commit([
      { type: `update`, value: { id: `4`, rank: 4, name: `D`, odds: 9 } },
    ])
    expect(enrichSpy).not.toHaveBeenCalled()
    expect(seen).toHaveLength(0)

    // Out-of-window watched update moving rank 4 -> 0 enters top 2.
    src.commit([
      { type: `update`, value: { id: `4`, rank: 0, name: `D`, odds: 9 } },
    ])
    expect([...q.keys()]).toEqual([`4`, `1`])

    // In-window watched update moving rank 0 -> 10 exits top 2 and backfills '2'.
    src.commit([
      { type: `update`, value: { id: `4`, rank: 10, name: `D`, odds: 9 } },
    ])
    expect([...q.keys()]).toEqual([`1`, `2`])
  })

  it(`reloads cleanly after source cleanup({ dependents: true }) following skipped volatile updates`, async () => {
    let ctx!: {
      begin: () => void
      write: (msg: { type: `insert` | `update`; value: ProbeRow }) => void
      commit: () => void
      markReady: () => void
    }
    let round = 0
    const col = createCollection<ProbeRow, string>({
      id: uid(`cleanup-src`),
      getKey: (r) => r.id,
      gcTime: Number.POSITIVE_INFINITY,
      sync: {
        sync: (params) => {
          ctx = params as typeof ctx
          round++
          params.begin()
          if (round === 1) {
            params.write({
              type: `insert`,
              value: { id: `1`, name: `A`, odds: 1 },
            })
            params.write({
              type: `insert`,
              value: { id: `2`, name: `B`, odds: 2 },
            })
          } else {
            params.write({
              type: `insert`,
              value: { id: `1`, name: `A-NEW`, odds: 99 },
            })
          }
          params.commit()
          params.markReady()
        },
        rowUpdateMode: `full`,
      },
    })
    cleanups.push(() => col.cleanup({ dependents: true }))

    const q = createLiveQueryCollection({
      id: uid(`cleanup-q`),
      getKey: (r) => r.id,
      query: (qb) =>
        qb.from({ e: col }).select(({ e }) => ({ id: e.id, name: e.name })),
    })
    await q.preload()
    const sub = q.subscribeChanges(() => {})
    expect(q.get(`1`)?.name).toBe(`A`)
    expect(q.get(`2`)?.name).toBe(`B`)

    ctx.begin()
    ctx.write({ type: `update`, value: { id: `1`, name: `A`, odds: 99 } })
    ctx.commit()

    sub.unsubscribe()
    await col.cleanup({ dependents: true })
    await q.preload()
    expect(q.get(`1`)?.name).toBe(`A-NEW`)
    expect(q.get(`2`)).toBeUndefined()
  })

  it(`subsumes nested watched paths across multiple subscribers in the union plan`, async () => {
    interface NestedRow {
      id: string
      Settings: { IsBetBuilderEnabled: boolean; Other: number }
      Meta: { a: { b: number } }
      odds: number
    }
    const src = createProbeSource<NestedRow>([
      {
        id: `1`,
        Settings: { IsBetBuilderEnabled: true, Other: 1 },
        Meta: { a: { b: 1 } },
        odds: 1,
      },
    ])
    const q1 = createLiveQueryCollection({
      id: uid(`nested-1`),
      getKey: (r) => r.id,
      query: (qb) =>
        qb.from({ e: src.collection }).select(({ e }) => ({
          id: e.id,
          bb: e.Settings.IsBetBuilderEnabled,
        })),
    })
    const q2 = createLiveQueryCollection({
      id: uid(`nested-2`),
      getKey: (r) => r.id,
      query: (qb) =>
        qb.from({ e: src.collection }).select(({ e }) => ({
          id: e.id,
          b: e.Meta.a.b,
        })),
    })
    await Promise.all([q1.preload(), q2.preload()])
    const s1Seen: Array<boolean> = []
    const s2Seen: Array<number> = []
    const s1 = q1.subscribeChanges((c) => s1Seen.push(c[0]!.value.bb))
    const s2 = q2.subscribeChanges((c) => s2Seen.push(c[0]!.value.b))
    cleanups.push(
      () => s1.unsubscribe(),
      () => s2.unsubscribe(),
    )

    const enrichSpy = vi.spyOn(src.collection._state, `enrichChangeMessage`)

    src.commit([
      {
        type: `update`,
        value: {
          id: `1`,
          Settings: { IsBetBuilderEnabled: true, Other: 2 },
          Meta: { a: { b: 1 } },
          odds: 2,
        },
      },
    ])
    expect(enrichSpy).not.toHaveBeenCalled()
    expect(s1Seen).toEqual([])
    expect(s2Seen).toEqual([])

    src.commit([
      {
        type: `update`,
        value: {
          id: `1`,
          Settings: { IsBetBuilderEnabled: false, Other: 2 },
          Meta: { a: { b: 1 } },
          odds: 2,
        },
      },
    ])
    expect(s1Seen).toEqual([false])
    expect(s2Seen).toEqual([])

    const q3 = createLiveQueryCollection({
      id: uid(`nested-3`),
      getKey: (r) => r.id,
      query: (qb) =>
        qb
          .from({ e: src.collection })
          .select(({ e }) => ({ id: e.id, Settings: e.Settings })),
    })
    await q3.preload()
    const s3Seen: Array<number> = []
    const s3 = q3.subscribeChanges((c) =>
      s3Seen.push(c[0]!.value.Settings.Other),
    )
    cleanups.push(() => s3.unsubscribe())

    src.commit([
      {
        type: `update`,
        value: {
          id: `1`,
          Settings: { IsBetBuilderEnabled: false, Other: 3 },
          Meta: { a: { b: 1 } },
          odds: 2,
        },
      },
    ])
    expect(s3Seen).toEqual([3])
    expect(s1Seen).toEqual([false])
    expect(s2Seen).toEqual([])
  })

  it(`delivers full enrichedEvents to loading watched subscribers while ready watched subscribers skip`, async () => {
    let markReady2!: () => void
    const src1 = createProbeSource<ProbeRow>([{ id: `1`, name: `A`, odds: 1 }])
    src1.collection.createIndex((r) => r.id, { indexType: BTreeIndex })
    const slowSrc = createCollection<{ id: string; eventId: string }, string>({
      id: uid(`slow`),
      getKey: (r) => r.id,
      gcTime: Number.POSITIVE_INFINITY,
      sync: {
        sync: (params) => {
          markReady2 = () => {
            params.begin()
            params.write({ type: `insert`, value: { id: `s1`, eventId: `1` } })
            params.commit()
            params.markReady()
          }
        },
      },
    })
    cleanups.push(() => slowSrc.cleanup({ dependents: true }))

    const qReady = createLiveQueryCollection({
      id: uid(`q-ready`),
      getKey: (r) => r.id,
      query: (qb) =>
        qb
          .from({ e: src1.collection })
          .select(({ e }) => ({ id: e.id, name: e.name })),
    })
    await qReady.preload()
    const readySeen: Array<number> = []
    const sReady = qReady.subscribeChanges((c) => readySeen.push(c.length))
    cleanups.push(() => sReady.unsubscribe())

    const qLoading = createLiveQueryCollection({
      id: uid(`q-loading`),
      getKey: (r) => r.id,
      query: (qb) =>
        qb
          .from({ s: slowSrc })
          .leftJoin({ e: src1.collection }, ({ s, e }) => eq(s.eventId, e.id))
          .select(({ s, e }) => ({ id: s.id, name: e.name })),
    })
    const sLoading = qLoading.subscribeChanges(() => {})
    cleanups.push(() => sLoading.unsubscribe())
    expect(qLoading.status).not.toBe(`ready`)

    src1.commit([{ type: `update`, value: { id: `1`, name: `A`, odds: 5 } }])
    expect(readySeen).toEqual([])

    markReady2()
    await qLoading.preload()
    expect(qLoading.status).toBe(`ready`)
    expect(qLoading.get(`s1`)?.name).toBe(`A`)
  })

  it(`delivers unwatched updates to createEffect alongside a watched live query`, async () => {
    const src = createProbeSource<ProbeRow>([{ id: `1`, name: `A`, odds: 1 }])
    const q = createLiveQueryCollection({
      id: uid(`eff-q`),
      getKey: (r) => r.id,
      query: (qb) =>
        qb
          .from({ e: src.collection })
          .select(({ e }) => ({ id: e.id, name: e.name })),
    })
    await q.preload()
    const qSeen: Array<number> = []
    const s = q.subscribeChanges((c) => qSeen.push(c.length))
    cleanups.push(() => s.unsubscribe())

    const effSeen: Array<Array<[string, number]>> = []
    const eff = createEffect({
      query: (qb) => qb.from({ e: src.collection }),
      onBatch: (evs) => {
        effSeen.push(
          evs.map((e) => [e.type, (e.value as unknown as ProbeRow).odds]),
        )
      },
    })
    cleanups.push(() => eff.dispose())

    src.commit([{ type: `update`, value: { id: `1`, name: `A`, odds: 7 } }])
    expect(effSeen.some((b) => b.some(([, o]) => o === 7))).toBe(true)
    expect(qSeen).toEqual([])
  })

  it(`updates LiveQueryObserver on a sorted collection when an unwatched compare field changes`, async () => {
    const src = createProbeSource<ProbeRow>(
      [
        { id: `1`, name: `A`, odds: 1 },
        { id: `2`, name: `B`, odds: 2 },
      ],
      { compare: (a: ProbeRow, b: ProbeRow) => a.odds - b.odds },
    )
    const q = createLiveQueryCollection({
      id: uid(`obs-q`),
      getKey: (r) => r.id,
      query: (qb) =>
        qb
          .from({ e: src.collection })
          .select(({ e }) => ({ id: e.id, name: e.name })),
    })
    await q.preload()
    const qSub = q.subscribeChanges(() => {})
    cleanups.push(() => qSub.unsubscribe())

    const obs = createLiveQueryObserver(src.collection)
    const unsubObs = obs.subscribe(() => {})
    cleanups.push(() => {
      unsubObs()
      obs.dispose()
    })
    const snapshotIds = () =>
      (obs.getSnapshot().data as ReadonlyArray<ProbeRow>).map((r) => r.id)
    expect(snapshotIds()).toEqual([`1`, `2`])

    src.commit([{ type: `update`, value: { id: `1`, name: `A`, odds: 10 } }])
    expect(snapshotIds()).toEqual([`2`, `1`])
  })

  it(`routes per-subscriber skipUpdate when two watched queries have different filters`, async () => {
    const src = createProbeSource<ProbeRow>([
      { id: `1`, name: `A`, active: true, odds: 1 },
    ])
    const qActive = createLiveQueryCollection({
      id: uid(`q-active`),
      getKey: (r) => r.id,
      query: (qb) =>
        qb
          .from({ e: src.collection })
          .where(({ e }) => eq(e.active, true))
          .select(({ e }) => ({ id: e.id, active: e.active })),
    })
    const qName = createLiveQueryCollection({
      id: uid(`q-name`),
      getKey: (r) => r.id,
      query: (qb) =>
        qb
          .from({ e: src.collection })
          .select(({ e }) => ({ id: e.id, name: e.name })),
    })
    await Promise.all([qActive.preload(), qName.preload()])
    const activeSeen: Array<number> = []
    const nameSeen: Array<Array<string>> = []
    const s1 = qActive.subscribeChanges((c) => activeSeen.push(c.length), {
      includeInitialState: false,
    })
    const s2 = qName.subscribeChanges(
      (c) => nameSeen.push(c.map((x) => x.value.name)),
      { includeInitialState: false },
    )
    cleanups.push(
      () => s1.unsubscribe(),
      () => s2.unsubscribe(),
    )

    // Only name changes: qActive's skipUpdate drops it while qName updates.
    src.commit([
      { type: `update`, value: { id: `1`, name: `B`, active: true, odds: 1 } },
    ])
    expect(nameSeen).toEqual([[`B`]])
    expect(activeSeen).toEqual([])

    // active -> false removes row from qActive while qName stays quiet.
    src.commit([
      { type: `update`, value: { id: `1`, name: `B`, active: false, odds: 1 } },
    ])
    expect(activeSeen).toEqual([1])
    expect(qActive.get(`1`)).toBeUndefined()
    expect(nameSeen).toEqual([[`B`]])

    // name changes while active is false: qActive stays empty, qName updates.
    src.commit([
      { type: `update`, value: { id: `1`, name: `C`, active: false, odds: 2 } },
    ])
    expect(qActive.size).toBe(0)
    expect(nameSeen).toEqual([[`B`], [`C`]])

    // active flips back to true: qActive re-inserts row.
    src.commit([
      { type: `update`, value: { id: `1`, name: `C`, active: true, odds: 2 } },
    ])
    expect(qActive.size).toBe(1)
    expect(qActive.get(`1`)?.active).toBe(true)
  })

  it(`propagates $hasPendingWrites through chained pass-through live query and keeps collection.get() fresh`, async () => {
    const src = createProbeSource<ProbeRow>(
      [{ id: `1`, name: `A`, odds: 1.5 }],
      { onUpdate: () => Promise.resolve() },
    )
    const mid = createLiveQueryCollection({
      id: uid(`chain-mid`),
      getKey: (r) => r.id,
      query: (qb) => qb.from({ e: src.collection }),
    })
    const leaf = createLiveQueryCollection({
      id: uid(`chain-leaf`),
      getKey: (r) => r.id,
      query: (qb) =>
        qb.from({ m: mid }).select(({ m }) => ({
          id: m.id,
          pending: m.$hasPendingWrites,
        })),
    })
    await leaf.preload()
    const leafSub = leaf.subscribeChanges(() => {}, {
      includeInitialState: false,
    })
    cleanups.push(() => leafSub.unsubscribe())
    expect(leaf.get(`1`)?.pending).toBe(false)

    let resolveMutation!: () => void
    const tx = createTransaction({
      autoCommit: false,
      mutationFn: () =>
        new Promise<void>((r) => {
          resolveMutation = r
        }),
    })
    tx.mutate(() => {
      src.collection.update(`1`, (draft) => {
        draft.odds = 2.5
      })
    })
    expect(leaf.get(`1`)?.pending).toBe(true)
    const cp = tx.commit()
    resolveMutation()
    await cp
    expect(leaf.get(`1`)?.pending).toBe(false)

    // Verify collection.get() returns fresh unwatched field even when enrichment was skipped.
    const src2 = createProbeSource<ProbeRow>([
      { id: `1`, name: `A`, odds: 1.5 },
    ])
    const q = createLiveQueryCollection({
      id: uid(`get-fresh`),
      getKey: (r) => r.id,
      query: (qb) =>
        qb
          .from({ e: src2.collection })
          .select(({ e }) => ({ id: e.id, name: e.name })),
    })
    await q.preload()
    const qs = q.subscribeChanges(() => {})
    cleanups.push(() => qs.unsubscribe())
    expect(src2.collection.get(`1`)?.odds).toBe(1.5)
    src2.commit([{ type: `update`, value: { id: `1`, name: `A`, odds: 9.9 } }])
    expect(src2.collection.get(`1`)?.odds).toBe(9.9)
  })

  it(`handles leftJoin self-join with disjoint watched paths on the same collection`, async () => {
    const src = createProbeSource<ProbeRow>([
      { id: `1`, parentId: `2`, name: `Child`, title: `T1`, odds: 1 },
      { id: `2`, parentId: null, name: `Parent`, title: `T2`, odds: 2 },
    ])
    src.collection.createIndex((r) => r.id, { indexType: BTreeIndex })
    const q = createLiveQueryCollection({
      id: uid(`self-left-join`),
      getKey: (r) => r.id,
      query: (qb) =>
        qb
          .from({ a: src.collection })
          .leftJoin({ b: src.collection }, ({ a, b }) => eq(a.parentId, b.id))
          .select(({ a, b }) => ({
            id: a.id,
            aName: a.name,
            bTitle: b.title,
          })),
    })
    await q.preload()
    const seen: Array<number> = []
    const sub = q.subscribeChanges((c) => seen.push(c.length), {
      includeInitialState: false,
    })
    cleanups.push(() => sub.unsubscribe())
    expect(q.get(`1`)?.bTitle).toBe(`T2`)

    const enrichSpy = vi.spyOn(src.collection._state, `enrichChangeMessage`)

    src.commit([
      {
        type: `update`,
        value: {
          id: `2`,
          parentId: null,
          name: `Parent`,
          title: `T2`,
          odds: 9,
        },
      },
    ])
    expect(enrichSpy).not.toHaveBeenCalled()
    expect(seen).toHaveLength(0)

    src.commit([
      {
        type: `update`,
        value: {
          id: `2`,
          parentId: null,
          name: `Parent`,
          title: `T2-NEW`,
          odds: 9,
        },
      },
    ])
    expect(q.get(`1`)?.bTitle).toBe(`T2-NEW`)
  })
})
