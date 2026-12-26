/**
 * # Which observer lease owns a Query row?
 *
 * This oracle owns which observer lease owns a Query row, checked on public
 * rows, row metadata and the Query cache at each cut, including after
 * dehydrate and hydrate. It owns `src/query.ts#queryCollectionOptions`.
 *
 * ```ts
 * collection.subscribeChanges(cb, { where }) // → each row stays public while any active committed lease needs it
 *                                            // → a reacquired lease keeps its result, when an older lease's release arrives late
 * collection.utils.writeDelete(key)          // → ends fetched ownership; a later writeInsert or writeUpsert starts an unowned lifetime
 * hydrate(queryClient, dehydratedState)      // → never resurrects a released owner
 * subscription.unsubscribe()                 // → overlapping rows keep the latest started accepted fetch or direct write, when a newer owner releases
 * ```
 *
 * A row stays public while any active committed observer lease needs it.
 * Reacquiring a demand starts a new lease that a delayed old release cannot
 * retire. Publication and hydration must not copy released leases back.
 * Direct delete ends the fetched lifetime; a new direct insert has no inferred
 * subset owner. Physical fetch starts and accepted direct writes order values
 * per key; releasing a newer owner cannot revert a continuously owned value.
 * Authority: Query guide, Direct Writes and Query Sync; Query cache staleness
 * and refetch rules; the original ownership oracle's documented lease laws.
 *
 * Five independent models retain only authored claims, causal positions or
 * successful lease results. The complete finite grammars preserve all 101
 * prior histories without reducing a generated-run budget. Real QueryClient,
 * Collection, metadata and dehydrate/hydrate paths record the original cuts.
 * Native SQLite and arbitrary transport retries are separate receiving paths.
 */
import fc from 'fast-check'
import { QueryObserver, hashKey } from '@tanstack/query-core'
import {
  DbClient,
  IR,
  collectionOptions,
  createCollection,
  createLiveQueryCollection,
  createTransaction,
  eq,
  getLoadSubsetDemandKey,
  inArray,
} from '@tanstack/db'
import { afterEach, vi } from 'vitest'
import {
  differs,
  oracleProperty,
  pass,
  violation,
} from '../../db/tests/oracle-property.js'

import { createDeferred } from '../../db/src/deferred.js'
import { persistedCollectionOptions } from '../../db-sqlite-persistence-core/src/index.js'
import { createNodeSQLitePersistence } from '../../node-db-sqlite-persistence/src/index.js'
import { BetterSqlite3SQLiteDriver } from '../../node-db-sqlite-persistence/src/node-driver.js'
import {
  compileSingleRowExpression,
  toBooleanPredicate,
} from '../../db/src/query/compiler/evaluators.js'
import { queryCollectionOptions } from '../src/query.js'
import { registerStartupResourceOracle } from './startup-resources-oracle.js'
import {
  categorySubset,
  cleanups,
  createOwnershipFixture,
  createOwnershipStorage,
  createPersistedOwnershipFixture,
  createQueryClient,
  detailOnly,
  persistedOwners,
  rows,
  runCleanups,
  selectOwnershipRows,
  shared,
} from './ownership-lifecycle-support.js'
import type { Observation, Verdict } from '../../db/tests/oracle-property.js'
import type { Item, MetadataRecorder } from './ownership-lifecycle-support.js'
import type { QueryCollectionUtils } from '../src/query.js'
import type { LoadSubsetOptions } from '@tanstack/db'
import type { QueryFunctionContext } from '@tanstack/query-core'

afterEach(runCleanups)

registerStartupResourceOracle({
  id: `query-db.startup-resources`,
  owns: [`src/query.ts#queryCollectionOptions`],
  create: (queryClient, id) =>
    createCollection(
      queryCollectionOptions({
        queryClient,
        queryKey: [`startup-rows`],
        queryFn: async () => [{ id }],
        getKey: (row) => row.id,
      }),
    ),
})

type RecordFact = (checkpoint: string, value: unknown) => void

/** Wait for a production boundary without computing an expected row. If the
 * boundary does not arrive, record the last fact and return; the property's
 * check identifies that cut rather than losing the mismatch to a setup error. */
async function boundary(test: () => boolean): Promise<boolean> {
  for (let turn = 0; turn < 200; turn++) {
    if (test()) return true
    await new Promise<void>((resolve) => setTimeout(resolve, 5))
  }
  return test()
}

/** Domain checks retain every observation cut in the old driver. No expected
 * value is recorded by a production callback: models build the owed facts
 * from authored history data, and this check compares the ordered trace. */
function checkCuts(
  actual: ReadonlyArray<Observation>,
  expected: ReadonlyArray<Observation>,
  law: string,
): Verdict {
  for (let i = 0; i < expected.length; i++) {
    const wanted = expected[i]!
    const got = actual[i]
    if (!got)
      return violation(
        wanted.checkpoint,
        'the promised observation cut was not reached',
        law,
      )
    const difference = differs(wanted.checkpoint, law, got, wanted)
    if (difference) return difference
  }
  return differs('trace-length', law, actual.length, expected.length) ?? pass
}
const solo: Item = { id: `solo`, category: `detail`, name: `Solo` }

type ReacquisitionHistory = {
  /** `Infinity`: reacquisition starts no fetch. `0`: it starts a refetch. */
  staleTime: number
  /** The refetch outcome. It has no effect when no refetch starts. */
  refetch: `rejects` | `same-rows` | `empty`
  /** The refetch settles before or after the older release publishes. */
  settles: `while-held` | `after-publication`
  /** Peer leases that also own `shared` until after the refetch. */
  peers: 0 | 1 | 2
  /** Rows in the reacquired lease's result; the second is owned only here. */
  rows: 1 | 2
}

type ReacquisitionObservation = {
  /** Public rows after reacquisition, while publication is still held. */
  held: Array<string>
  /** Public rows after the held transactions publish. */
  published: Array<string>
  /** Public rows after the refetch, if any, has settled. */
  settled: Array<string>
  /** Public rows after every peer is released. */
  peerReleased: Array<string>
  /** Public rows after the reacquired demand is released. */
  released: Array<string>
  /** Query function calls. Query staleness decides this count. */
  queryCalls: number
}

/**
 * The model keeps each active lease's latest successful result. Public
 * synced rows are the union of those results at the last publication. Each
 * peer's result is always `shared`; peers are active until `peerReleased`.
 * A peer hides a lost `shared` until the peers leave, which is why that
 * checkpoint exists; the lease-only `solo` row shows a loss at once. While the optimistic blocker
 * holds publication, the public view is the blocker plus the rows published
 * before the release, which the first lease owned. The model does not
 * represent tombstones, ownership maps, or sync transactions.
 */
const modelReacquisition = (
  history: ReacquisitionHistory,
): ReacquisitionObservation => {
  const cached = history.rows === 2 ? [shared.id, solo.id] : [shared.id]
  const refetchStarts = history.staleTime === 0
  const refetched = !refetchStarts
    ? cached
    : history.refetch === `empty`
      ? []
      : // Both a same-rows result and a failed refetch leave the rows owned.
        cached
  const union = (...results: Array<Array<string>>) =>
    [...new Set(results.flat())].sort()
  const peerRows = history.peers > 0 ? [shared.id] : []
  return {
    held: union([`blocker`], cached, peerRows),
    published: union(
      history.settles === `while-held` ? refetched : cached,
      peerRows,
    ),
    settled: union(refetched, peerRows),
    peerReleased: union(refetched),
    released: [],
    queryCalls: 1 + history.peers + (refetchStarts ? 1 : 0),
  }
}

/**
 * The grammar crosses the refetch's start, outcome, and placement relative to
 * the older release's publication. A fresh reacquisition starts no refetch,
 * so it has one history. The `empty` histories reject a design that keeps the
 * row for any reacquired demand. The `rejects` and `same-rows` histories
 * that settle after publication reject a design that skips the cached
 * result because the older lease left an ownership entry behind. Removing
 * the already-applied guard altogether also passes this table; the
 * persisted direct-write histories that keep an accepted write through a
 * refetch start reject that repair. A repair that treats every empty
 * ownership entry as unapplied also passes this table; the sibling history
 * that keeps a direct insert through a refetch start of an empty result
 * rejects it. Each history runs with zero, one, or two peers and with a
 * one- or two-row result. With a peer, the older release keeps `shared`,
 * so only the `peerReleased` checkpoint shows whether the reacquired lease
 * owns it. On the original defect `shared` survives while a peer owns it
 * and disappears when the peers leave, while `solo` disappears at
 * publication. Two peers check that releasing every other owner, not just
 * one, leaves the reacquired lease as the row's owner.
 */
const reacquisitionHistories: Array<ReacquisitionHistory> = (
  [0, 1, 2] as const
).flatMap((peers) =>
  ([1, 2] as const).flatMap((resultRows) => [
    {
      staleTime: Number.POSITIVE_INFINITY,
      refetch: `rejects` as const,
      settles: `after-publication` as const,
      peers,
      rows: resultRows,
    },
    ...([`rejects`, `same-rows`, `empty`] as const).flatMap((refetch) =>
      ([`while-held`, `after-publication`] as const).map((settles) => ({
        staleTime: 0,
        refetch,
        settles,
        peers,
        rows: resultRows,
      })),
    ),
  ]),
)

/**
 * ## Published owners never name a released observer lease
 *
 * Law: each publication records, for each row, the observer leases that own
 * it. A released lease is not an owner, even while its release waits behind
 * held publication. A later lease that claims the row during that wait
 * must not copy the released lease back into the row's owners from metadata
 * that has not yet published the release. A hydrated client trusts those
 * owners: a row stays public there while any recorded owner may still need
 * it, so a stale owner keeps the row alive after its last real owner is
 * released.
 *
 * Authority: the file's opening law (a row remains public while any committed
 * owner needs it), and the hydration history above, which releases a
 * hydrated demand and expects its rows to leave. The reacquisition table
 * above changes how a released lease's ownership entry is read; this table
 * keeps a repair from simply deleting that entry at release.
 *
 * Limits: one row, one released lease `a`, one claiming lease `b`, and an
 * optional peer lease `c` that is never released. `a` may be reacquired
 * without cached data before `b` claims the row; its fetch then fails, so
 * the reacquired lease never applies a result. Hydration uses the public
 * `DbClient.dehydrate` and `hydrate` paths with a fresh QueryClient. Native
 * persistence and cold persisted scans are owned by the persisted histories.
 */
type PublishedOwnerHistory = {
  /** `b` claims the row while `a`'s release is held, or after it publishes. */
  claims: `while-held` | `after-publication`
  /** Whether peer `c` also owns the row and stays acquired. */
  peer: boolean
  /** Whether `a` is reacquired without cached data and its fetch fails. */
  reacquired: boolean
}

type PublishedOwnerObservation = {
  /** Owner edges for the row in the dehydrated state. Keys are opaque. */
  dehydratedOwners: number
  /** Public rows in the hydrated client after it acquires `b`. */
  hydratedLoaded: Array<string>
  /** Public rows in the hydrated client after it releases `b`. */
  hydratedReleased: Array<string>
}

/**
 * The model records the set of active leases whose result holds the row. A
 * release removes its lease at once, regardless of publication. Hydration
 * copies that set; after the hydrated client releases `b`, the row stays
 * exactly when another recorded owner remains. Publication timing is absent
 * from the model, because the law says it cannot change the owner set.
 */
const modelPublishedOwners = (
  history: PublishedOwnerHistory,
): PublishedOwnerObservation => {
  const activeOwners = new Set([`a`, ...(history.peer ? [`c`] : [])])
  activeOwners.delete(`a`)
  activeOwners.add(`b`)
  const afterHydratedRelease = new Set(activeOwners)
  afterHydratedRelease.delete(`b`)
  return {
    dehydratedOwners: activeOwners.size,
    hydratedLoaded: [shared.id],
    hydratedReleased: afterHydratedRelease.size > 0 ? [shared.id] : [],
  }
}

/**
 * `while-held` reaches the premise: `b`'s sync transaction reads row
 * metadata that still names `a`. `after-publication` is the nearby boundary
 * where the release has published first. The peer histories require `c` to
 * remain an owner, so a repair that drops every metadata owner at release,
 * or one that ignores recorded owners on hydration, fails them. A repair that
 * deletes the released lease's ownership entry at release instead of keeping
 * it until publication fails the `while-held` histories. Without a peer, it
 * fails at both the owner count and the leaked hydrated row; with a peer,
 * `c` keeps the row public, so only the owner count distinguishes it.
 *
 * The `reacquired` histories reject a repair that deletes the released
 * entry when the Query is reacquired. The reacquired lease has no result
 * yet, so `b` reads metadata naming `a` while `a` looks unresolved and
 * copies it back. A later result for `a` would correct the edge, so `a`'s
 * fetch fails and it never applies one. The model is unchanged: a lease
 * without a successful result owns nothing.
 */
const publishedOwnerHistories: Array<PublishedOwnerHistory> = (
  [`while-held`, `after-publication`] as const
).flatMap((claims) =>
  [false, true].flatMap((peer) =>
    [false, true].map((reacquired) => ({ claims, peer, reacquired })),
  ),
)

/** The old complete finite grammar is retained: 42 reacquisitions and eight
 * dehydrate/hydrate histories. Neither family had a generated-run budget or
 * literal reach table to retire. Publication holds and row observations are
 * the original real QueryClient cuts, now judged by the framework check. */
oracleProperty({
  id: 'query-db.ownership.reacquisition',
  law: {
    statement:
      'A reacquired observer lease owns the current successful result until its own release; a delayed release of an older lease cannot retire it.',
    authority:
      'docs/collections/query-collection.md#direct-writes-and-query-sync and the documented Query stale/refetch behavior.',
    limits:
      'One released/reacquired on-demand demand, one/two rows, zero/two peer leases and an unrelated publication blocker; no native persistence.',
  },
  owns: [`src/query.ts#queryCollectionOptions`],
  histories: reacquisitionHistories,
  label: (h) =>
    JSON.stringify(h, (_key, value) =>
      value === Infinity ? 'Infinity' : value,
    ),
  model: modelReacquisition,
  driver: async (history, observe) => {
    try {
      const id = `reacquired-lease-${history.staleTime}-${history.refetch}-${history.settles}-${history.peers}-${history.rows}`
      const detail = categorySubset(`detail`)
      const peerSubsets = [
        categorySubset(`list`),
        {
          where: new IR.Func(`in`, [
            new IR.PropRef([`category`]),
            new IR.Value([`peer`, `shared`]),
          ]),
        },
      ].slice(0, history.peers)
      const leaseResult = history.rows === 2 ? [shared, solo] : [shared]
      const blocker = { id: `blocker`, category: `local`, name: `Blocker` }
      const persistence = createDeferred<void>()
      const refetch = createDeferred<Array<Item>>()
      void refetch.promise.catch(() => undefined)
      const { collection, queryFn } = createOwnershipFixture({
        id,
        results: [leaseResult, ...peerSubsets.map(() => [shared])],
        staleTime: history.staleTime,
      })
      queryFn.mockImplementationOnce(() => refetch.promise)
      const settleRefetch = () => {
        if (history.refetch === `rejects`)
          refetch.reject(new Error(`refetch failed`))
        else
          refetch.resolve(
            history.refetch === `empty`
              ? []
              : leaseResult.map((item) => ({ ...item })),
          )
      }
      const settleTurn = async () => {
        for (let turn = 0; turn < 3; turn++)
          await new Promise<void>((resolve) => setTimeout(resolve, 0))
      }
      const mutation = createTransaction({
        mutationFn: () => persistence.promise,
      })

      await collection._sync.loadSubset(detail)
      for (const peer of peerSubsets) await collection._sync.loadSubset(peer)
      mutation.mutate(() => collection.insert(blocker))
      cleanups.push(async () => {
        persistence.resolve()
        refetch.reject(new Error(`cleanup`))
        await mutation.when(`settled`).catch(() => undefined)
      })

      // The release's sync transaction is accepted but held behind the blocker.
      const pendingBefore = collection._state.pendingSyncedTransactions.length
      collection._sync.unloadSubset(detail)
      const accepted = await boundary(
        () =>
          collection._state.pendingSyncedTransactions.length > pendingBefore,
      )
      observe('release-accepted', {
        before: pendingBefore,
        after: collection._state.pendingSyncedTransactions.length,
      })
      if (!accepted) return
      const reacquired = Promise.resolve(collection._sync.loadSubset(detail))
      void reacquired.catch(() => undefined)
      await settleTurn()
      observe('held', rows(collection))

      if (history.settles === `while-held`) {
        settleRefetch()
        await settleTurn()
      }
      persistence.resolve()
      await mutation.when(`settled`)
      await settleTurn()
      observe('published', rows(collection))

      if (history.settles === `after-publication`) {
        settleRefetch()
        await settleTurn()
      }
      await reacquired.catch(() => undefined)
      observe('settled', rows(collection))

      for (const peer of peerSubsets) {
        collection._sync.unloadSubset(peer)
        await settleTurn()
      }
      observe('peerReleased', rows(collection))

      collection._sync.unloadSubset(detail)
      await settleTurn()

      observe('released', rows(collection))
      observe('queryCalls', queryFn.mock.calls.length)
    } finally {
      await runCleanups()
    }
  },
  check: (_h, trace, expected) => {
    const release = trace[0]
    if (release?.checkpoint !== 'release-accepted')
      return violation(
        'release-accepted',
        'release acceptance not observed',
        'lease ownership',
      )
    const counts = release.value as { before: number; after: number }
    if (!(counts.after > counts.before))
      return violation(
        'release-accepted',
        'the held release did not enter the accepted sync queue',
        'lease ownership',
      )
    return checkCuts(
      trace.slice(1),
      Object.entries(expected).map(([checkpoint, value]) => ({
        checkpoint,
        value,
      })),
      'lease ownership',
    )
  },
})

oracleProperty({
  id: 'query-db.ownership.published-owners',
  law: {
    statement:
      'Publication records only active leases with successful results; hydration cannot resurrect a released owner.',
    authority:
      'docs/collections/query-collection.md#direct-writes-and-query-sync; DbClient dehydrate/hydrate row-ownership contract.',
    limits:
      'One released lease, one claimant and optional surviving peer; the reacquired original fetch may reject. Native SQLite is a separate receiving path.',
  },
  owns: [`src/query.ts#queryCollectionOptions`],
  histories: publishedOwnerHistories,
  model: modelPublishedOwners,
  driver: async (history, observe) => {
    try {
      const id = `published-owners-${history.claims}-${history.peer}-${history.reacquired}`
      const subset = (category: string): LoadSubsetOptions => ({
        where: new IR.Func(`in`, [
          new IR.PropRef([`category`]),
          new IR.Value([category, `shared`]),
        ]),
      })
      const [a, b, c] = [subset(`a`), subset(`b`), subset(`c`)]
      // Query keys embed the subset as JSON, so `a`'s key holds `\"a\"`.
      const isQueryForA = (queryKey: unknown) =>
        JSON.stringify(queryKey).includes(`\\"a\\"`)
      const reacquiredFetch = createDeferred<Array<Item>>()
      void reacquiredFetch.promise.catch(() => undefined)
      const createClient = (
        queryFn: (context: QueryFunctionContext) => Promise<Array<Item>> = () =>
          Promise.resolve([shared]),
      ) => {
        const queryClient = createQueryClient()
        const descriptor = collectionOptions(
          queryCollectionOptions<Item>({
            id,
            queryClient,
            queryKey: [id],
            queryFn,
            getKey: (item) => item.id,
            syncMode: `on-demand`,
            startSync: true,
          }),
        )
        const client = new DbClient({ queryClient })
        cleanups.push(async () => {
          await client.cleanup()
          queryClient.clear()
        })
        return {
          client,
          queryClient,
          collection: client.collection(descriptor),
        }
      }
      const settleTurn = async () => {
        for (let turn = 0; turn < 3; turn++)
          await new Promise<void>((resolve) => setTimeout(resolve, 0))
      }

      let fetchesForA = 0
      const server = createClient(({ queryKey }) => {
        if (isQueryForA(queryKey) && fetchesForA++ > 0)
          return reacquiredFetch.promise
        return Promise.resolve([shared])
      })
      const blocker = { id: `blocker`, category: `local`, name: `Blocker` }
      const persistence = createDeferred<void>()
      const mutation = createTransaction({
        mutationFn: () => persistence.promise,
      })
      cleanups.push(async () => {
        persistence.resolve()
        reacquiredFetch.reject(new Error(`cleanup`))
        await mutation.when(`settled`).catch(() => undefined)
      })

      await server.collection._sync.loadSubset(a)
      if (history.peer) await server.collection._sync.loadSubset(c)
      mutation.mutate(() => server.collection.insert(blocker))
      server.collection._sync.unloadSubset(a)
      let reacquired: Promise<unknown> | undefined
      if (history.reacquired) {
        await settleTurn()
        server.queryClient.removeQueries({
          predicate: (query) => isQueryForA(query.queryKey),
        })
        reacquired = Promise.resolve(server.collection._sync.loadSubset(a))
        void reacquired.catch(() => undefined)
        await settleTurn()
      }
      const failReacquiredFetch = async () => {
        const pending = reacquired
        if (!pending) return
        reacquiredFetch.reject(new Error(`reacquired fetch failed`))
        await pending.catch(() => undefined)
        await settleTurn()
      }
      if (history.claims === `while-held`) {
        const claimed = Promise.resolve(server.collection._sync.loadSubset(b))
        await settleTurn()
        await failReacquiredFetch()
        persistence.resolve()
        await mutation.when(`settled`)
        await claimed
      } else {
        persistence.resolve()
        await mutation.when(`settled`)
        await settleTurn()
        await server.collection._sync.loadSubset(b)
        await failReacquiredFetch()
      }
      await settleTurn()
      const state = server.client.dehydrate({
        shouldDehydrateCollection: () => true,
      })
      const sharedRow = state.collections
        .flatMap((chunk) => chunk.rows)
        .find((row) => row.key === shared.id)
      const owners = (
        sharedRow?.metadata as
          { queryCollection?: { owners?: Record<string, true> } } | undefined
      )?.queryCollection?.owners

      const browser = createClient()
      browser.client.hydrate(state)
      await browser.collection._sync.loadSubset(b)
      observe('hydratedLoaded', rows(browser.collection))
      browser.collection._sync.unloadSubset(b)
      await settleTurn()

      observe('dehydratedOwners', Object.keys(owners ?? {}).length)
      observe('hydratedReleased', rows(browser.collection))
    } finally {
      await runCleanups()
    }
  },
  check: (_h, trace, expected) =>
    checkCuts(
      trace,
      [
        { checkpoint: 'hydratedLoaded', value: expected.hydratedLoaded },
        { checkpoint: 'dehydratedOwners', value: expected.dehydratedOwners },
        { checkpoint: 'hydratedReleased', value: expected.hydratedReleased },
      ],
      'published owners',
    ),
})

/** Row lifetime laws from Query guide Direct Writes and Query Sync. A delete
 * ends all fetched claims; a later insert/upsert starts an unowned lifetime.
 * Each action below is authored by the finite history, independent of cache
 * events, Collection membership and production commit timing. */
type LifetimeHistory = {
  ownerCount: 1 | 2
  withMetadata: boolean
  history:
    | 'update'
    | 'delete'
    | 'delete-insert'
    | 'delete-upsert'
    | 'delete-insert-refetch'
}
const lifetimeId = (h: LifetimeHistory) =>
  `direct-row-lifetime-${h.ownerCount}-${h.withMetadata}-${h.history}`
const lifetimeHistories: Array<LifetimeHistory> = ([1, 2] as const).flatMap(
  (ownerCount) =>
    [false, true].flatMap((withMetadata) =>
      (
        [
          'update',
          'delete',
          'delete-insert',
          'delete-upsert',
          'delete-insert-refetch',
        ] as const
      ).map((history) => ({ ownerCount, withMetadata, history })),
    ),
)
function lifetimeModel(h: LifetimeHistory): Array<Observation> {
  const expected: Array<Observation> = []
  const demands = [categorySubset('detail'), categorySubset('list')].slice(
    0,
    h.ownerCount,
  )
  // This is only the documented exact Query-key representation. Claim lifetime
  // is decided by the independent set of authored demand indices below.
  const hashes = demands.map((d) =>
    hashKey([lifetimeId(h), getLoadSubsetDemandKey(d)]),
  )
  const claims = new Set<number>()
  let name: string | undefined
  let direct = false
  const row = () =>
    expected.push({
      checkpoint: `row:${expected.length}`,
      value: {
        name,
        rows: name ? [shared.id] : [],
        ...(h.withMetadata
          ? { owners: [...claims].map((i) => hashes[i]!).sort() }
          : {}),
      },
    })
  for (let i = 0; i < h.ownerCount; i++) {
    claims.add(i)
    name = shared.name
    row()
  }
  if (h.history === 'update') {
    name = 'Updated'
    row()
  } else {
    name = undefined
    claims.clear()
    row()
    if (h.history !== 'delete') {
      name = 'Reinserted'
      direct = true
      row()
    }
  }
  if (h.history === 'delete-insert-refetch') {
    for (let i = 0; i < h.ownerCount; i++) claims.add(i)
    name = 'Server result'
    direct = false
    row()
  }
  for (let i = 0; i < h.ownerCount; i++) {
    claims.delete(i)
    if (claims.size === 0 && !direct) name = undefined
    row()
  }
  expected.push({
    checkpoint: 'queryCalls',
    value: h.ownerCount * (h.history === 'delete-insert-refetch' ? 2 : 1),
  })
  return expected
}

/** Fetch-start and accepted direct-write positions are authored actions. Cache
 * edits invalidate evidence but create no physical fetch position. Comparing
 * the two positions yields the authority at acquisition and after release.
 * An acquisition after an unverified cache edit revalidates; its rows are
 * observed while that server result is still pending, when only the accepted
 * direct writes may be visible. */
type DirectOrderHistory = {
  order: 'write-first' | 'fetch-first'
  laterWrite: 'none' | 'same-key' | 'other-key'
  cacheEdit: boolean
  finalRefetch: boolean
}
const directOrderHistories: Array<DirectOrderHistory> = (
  ['write-first', 'fetch-first'] as const
).flatMap((order) =>
  (['none', 'same-key', 'other-key'] as const).flatMap((laterWrite) =>
    [false, true].flatMap((cacheEdit) =>
      [false, true].map((finalRefetch) => ({
        order,
        laterWrite,
        cacheEdit,
        finalRefetch,
      })),
    ),
  ),
)
function directOrderModel(h: DirectOrderHistory): Array<Observation> {
  let position = 0
  let directX: { value: string; position: number } | undefined
  let remoteX: { value: string; position: number } | undefined
  if (h.order === 'write-first')
    directX = { value: 'Written', position: ++position }
  remoteX = { value: 'Server 1', position: ++position }
  if (h.order === 'fetch-first')
    directX = { value: 'Written', position: ++position }
  if (h.laterWrite === 'same-key')
    directX = { value: 'Later write', position: ++position }
  if (h.laterWrite === 'other-key') position++
  if (h.finalRefetch) remoteX = { value: 'Server 2', position: ++position }
  const revalidated = h.cacheEdit && !h.finalRefetch
  if (revalidated) remoteX = { value: 'Server 2', position: ++position }
  if (!directX) throw Error('Illegal authored direct-write history')
  const remoteMayReplace = remoteX.position > directX.position
  return [
    // An unverified cache edit starts a revalidating fetch. Until its server
    // result lands, the rows are the accepted direct writes alone.
    ...(revalidated
      ? [
          {
            checkpoint: 'pending',
            value: {
              x: directX.value,
              y: h.laterWrite === 'other-key' ? 'Other write' : undefined,
              z: undefined,
            },
          },
        ]
      : []),
    {
      checkpoint: 'acquisition-work',
      value: {
        before: 1 + Number(h.finalRefetch),
        after: 1 + Number(h.finalRefetch) + Number(revalidated),
      },
    },
    {
      checkpoint: 'acquired',
      value: {
        x: remoteMayReplace ? remoteX.value : directX.value,
        y:
          h.laterWrite === 'other-key' && !h.finalRefetch && !revalidated
            ? 'Other write'
            : undefined,
      },
    },
    // The peer keeps its own fetched row until a Query fetch replaces it. The
    // writer's direct write does not patch a Query that another Collection owns
    // (docs/collections/query-collection.md, Accepted on-demand direct write).
    // A refetch, from the peer's final refetch or the acquisition's
    // revalidation, replaces the Query result the peer projects.
    {
      checkpoint: 'peer-acquired',
      value: { x: h.finalRefetch || revalidated ? 'Server 2' : 'Server 1' },
    },
    {
      checkpoint: 'released',
      value: remoteMayReplace ? undefined : directX.value,
    },
  ]
}

/** The docs settle that an on-demand Collection that has not acquired its scope
 * "may instead revalidate on acquisition" after another Collection's cache
 * edit. A revalidating acquisition may make one refetch, or none. Without the
 * refetch the unverified edit is still not applied, so the accepted direct rows
 * stand. This accepts either outcome for a revalidating history, normalizing
 * each checkpoint's permitted value to the model's own; any other value, and two
 * or more refetches, still differ. */
function permitRevalidation(
  trace: ReadonlyArray<Observation>,
  expected: ReadonlyArray<Observation>,
): Array<Observation> {
  const at = (checkpoint: string) =>
    expected.find((entry) => entry.checkpoint === checkpoint)
  const work = at(`acquisition-work`)?.value as
    { before: number; after: number } | undefined
  const pending = at(`pending`)?.value as
    { x: string | undefined; y: string | undefined } | undefined
  if (
    work === undefined ||
    pending === undefined ||
    work.after !== work.before + 1
  )
    return [...trace]
  const direct = pending.x
  return trace.map((entry) => {
    const want = at(entry.checkpoint)
    if (want === undefined) return entry
    const got = entry.value as Record<string, unknown>
    if (entry.checkpoint === `acquisition-work`) {
      const extra =
        (got as { after: number; before: number }).after -
        (got as { after: number; before: number }).before
      return extra === 0 || extra === 1
        ? { ...entry, value: want.value }
        : entry
    }
    if (entry.checkpoint === `acquired`) {
      const value = got as { x: unknown; y: unknown }
      const wanted = want.value as { x: unknown; y: unknown }
      const okX = value.x === wanted.x || value.x === direct
      const okY = value.y === wanted.y || value.y === pending.y
      return okX && okY ? { ...entry, value: want.value } : entry
    }
    if (entry.checkpoint === `released`) {
      const released = entry.value as string | undefined
      return released === want.value || released === direct
        ? { ...entry, value: want.value }
        : entry
    }
    if (entry.checkpoint === `peer-acquired`) {
      // Without the refetch the peer keeps its fetched row.
      const value = got as { x: unknown }
      return value.x === `Server 1` ||
        value.x === (want.value as { x: unknown }).x
        ? { ...entry, value: want.value }
        : entry
    }
    return entry
  })
}

/** A complete finite overlap grammar retains the original seven histories.
 * Started positions order accepted values, while independent claim indices
 * decide presence. Reacquisition starts a new row lifetime from its own cache. */
type OverlapHistory = {
  existingOwner: boolean
  settleNewerFirst: boolean
  directWrite: 'none' | 'between' | 'after'
  sameValue: boolean
}
const overlapHistories: Array<OverlapHistory> = [
  ...[false, true].flatMap((existingOwner) =>
    [false, true].map((settleNewerFirst) => ({
      existingOwner,
      settleNewerFirst,
      directWrite: 'none' as const,
      sameValue: false,
    })),
  ),
  {
    existingOwner: true,
    settleNewerFirst: true,
    directWrite: 'none',
    sameValue: true,
  },
  {
    existingOwner: true,
    settleNewerFirst: true,
    directWrite: 'between',
    sameValue: false,
  },
  {
    existingOwner: true,
    settleNewerFirst: true,
    directWrite: 'after',
    sameValue: false,
  },
]
function overlapModel(h: OverlapHistory): Array<Observation> {
  const expected: Array<Observation> = [
    {
      checkpoint: 'scope-admission',
      value: {
        distinct: true,
        initialMatchesOlder: true,
        olderMatchesOlder: true,
        newerMatchesNewer: true,
      },
    },
  ]
  let position = 0
  let acceptedAt = 0
  let value: string | undefined
  const owners = new Set<'older' | 'newer'>()
  let rowIndex = 0
  const row = () =>
    expected.push({
      checkpoint: `row:${rowIndex++}`,
      value: {
        name: owners.size > 0 ? value : undefined,
        present: owners.size > 0,
      },
    })
  const fetch = (owner: 'older' | 'newer', started: number, name: string) => {
    owners.add(owner)
    if (started > acceptedAt) {
      acceptedAt = started
      value = name
    }
  }
  const write = () => {
    value = 'Manual'
    acceptedAt = ++position
    row()
  }
  if (h.existingOwner) {
    fetch('older', ++position, 'Initial')
    row()
  }
  const older = ++position
  expected.push({
    checkpoint: 'older-started',
    value: h.existingOwner ? 2 : 1,
  })
  if (h.directWrite === 'between') write()
  const newer = ++position
  expected.push(
    { checkpoint: 'newer-started', value: h.existingOwner ? 3 : 2 },
    { checkpoint: 'physical-queries', value: 2 },
  )
  if (h.directWrite === 'after') write()
  const settle = (owner: 'older' | 'newer') => {
    fetch(
      owner,
      owner === 'older' ? older : newer,
      owner === 'older' ? 'Older' : h.sameValue ? 'Initial' : 'Newer',
    )
    row()
  }
  if (h.settleNewerFirst) {
    settle('newer')
    settle('older')
  } else {
    settle('older')
    settle('newer')
  }
  const release = (owner: 'older' | 'newer') => {
    owners.delete(owner)
    row()
  }
  if (h.existingOwner) {
    release('older')
    release('newer')
  } else {
    release('newer')
    release('older')
  }
  if (!h.existingOwner && h.settleNewerFirst && h.directWrite === 'none') {
    owners.add('older')
    value = 'Older'
    row()
    expected.push({ checkpoint: 'older-reacquired-work', value: 2 })
    owners.delete('older')
    row()
    owners.add('newer')
    value = h.sameValue ? 'Initial' : 'Newer'
    row()
    expected.push({ checkpoint: 'newer-reacquired-work', value: 2 })
  }
  return expected
}

async function runDirectRowLifetimeHistory(
  { ownerCount, withMetadata, history }: LifetimeHistory,
  observe: RecordFact,
): Promise<void> {
  const id = `direct-row-lifetime-${ownerCount}-${withMetadata}-${history}`
  const replacement = { ...shared, name: `Reinserted` }
  const serverReplacement = { ...shared, name: `Server result` }
  const initialResults = Array.from({ length: ownerCount }, () => [shared])
  const laterResults = Array.from({ length: ownerCount }, () => [
    serverReplacement,
  ])
  const metadata: MetadataRecorder = { rows: new Map(), writes: [] }
  const { collection, queryFn } = createOwnershipFixture({
    id,
    results: [...initialResults, ...laterResults],
    metadataRecorder: withMetadata ? metadata : undefined,
  })
  const demands = [categorySubset(`detail`), categorySubset(`list`)].slice(
    0,
    ownerCount,
  )
  let cut = 0
  const recordRow = () =>
    observe('row:' + cut++, {
      name: collection.get(shared.id)?.name,
      rows: rows(collection),
      ...(withMetadata
        ? {
            owners: persistedOwners(
              collection._state.syncedMetadata,
              shared.id,
            ),
          }
        : {}),
    })
  for (const demand of demands) {
    await collection._sync.loadSubset(demand)
    recordRow()
  }
  if (history === `update`) {
    await collection.utils.writeUpdate({ id: shared.id, name: `Updated` })
    recordRow()
  } else {
    await collection.utils.writeDelete(shared.id)
    recordRow()
    if (history !== `delete`) {
      if (history === `delete-upsert`)
        await collection.utils.writeUpsert(replacement)
      else await collection.utils.writeInsert(replacement)
      recordRow()
    }
  }
  if (history === `delete-insert-refetch`) {
    await collection.utils.refetch()
    recordRow()
  }
  for (const demand of demands) {
    collection._sync.unloadSubset(demand)
    recordRow()
  }
  observe('queryCalls', queryFn.mock.calls.length)
}

async function runDirectWriteOrderHistory(
  { order, laterWrite, cacheEdit, finalRefetch }: DirectOrderHistory,
  observe: RecordFact,
): Promise<void> {
  type Row = { id: string; name: string }
  const queryClient = createQueryClient()
  const queryKey = [`shared-post-write-cached-before-acquisition`]
  let requestNumber = 0
  // The revalidating request of an acquisition after a cache edit waits here,
  // so the rows can be read while the server result is still pending.
  const revalidation = createDeferred<Array<Row>>()
  let holdNextRequest = false
  const queryFn = vi.fn(() => {
    const name = ++requestNumber === 1 ? `Server 1` : `Server 2`
    if (holdNextRequest) {
      holdNextRequest = false
      return revalidation.promise
    }
    return Promise.resolve([{ id: `x`, name }])
  })
  const makeCollection = (id: string) =>
    createCollection(
      queryCollectionOptions<Row>({
        id,
        queryClient,
        queryKey,
        queryFn,
        getKey: (row) => row.id,
        syncMode: `on-demand`,
        staleTime: Infinity,
        startSync: true,
      }),
    )
  const a = makeCollection(`cached-newer-a`)
  const b = makeCollection(`cached-newer-b`)
  cleanups.push(async () => {
    revalidation.resolve([{ id: `x`, name: `Server 2` }])
    await Promise.all([a.cleanup(), b.cleanup()])
    queryClient.clear()
  })
  const writeX = async (name: string) => {
    if (a.has(`x`)) await a.utils.writeUpdate({ id: `x`, name })
    else await a.utils.writeInsert({ id: `x`, name })
  }
  const fetchB = async (first: boolean) => {
    if (first) await b._sync.loadSubset({})
    else await b.utils.refetch({ throwOnError: true })
  }
  if (order === `write-first`) await writeX(`Written`)
  await fetchB(true)
  if (order === `fetch-first`) await writeX(`Written`)
  if (laterWrite === `same-key`) await writeX(`Later write`)
  if (laterWrite === `other-key`) {
    await a.utils.writeInsert({ id: `y`, name: `Other write` })
  }
  if (cacheEdit) {
    // `z` is no direct write's row, so the edit's only route to the Collection
    // is the cached result itself; a direct write of `x` would mask it.
    queryClient.setQueryData(queryKey, [
      { id: `x`, name: `Local cache edit` },
      { id: `z`, name: `Local cache edit` },
    ])
  }
  if (finalRefetch) await fetchB(false)
  const callsBeforeAcquisition = queryFn.mock.calls.length
  const revalidating = cacheEdit && !finalRefetch
  holdNextRequest = revalidating
  const acquisition = a._sync.loadSubset({})
  if (revalidating) {
    // Read the rows before the revalidating server result lands. The cache
    // edit must not reach them; the accepted direct writes still hold.
    await boundary(
      () => queryFn.mock.calls.length === callsBeforeAcquisition + 1,
    )
    // Let the acquisition finish applying whatever it already has, so a rows
    // change that waits on direct writes or cache updates shows up here.
    for (let turn = 0; turn < 5; turn++)
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    observe('pending', {
      x: a.get('x')?.name,
      y: a.get('y')?.name,
      z: a.get('z')?.name,
    })
  }
  holdNextRequest = false
  revalidation.resolve([{ id: `x`, name: `Server 2` }])
  await acquisition
  observe('acquisition-work', {
    before: callsBeforeAcquisition,
    after: queryFn.mock.calls.length,
  })
  observe('acquired', { x: a.get('x')?.name, y: a.get('y')?.name })
  // The peer already acquired this Query, so it projects the Query's cache
  // rows, including a cache patch the writer made.
  observe('peer-acquired', { x: b.get('x')?.name })
  a._sync.unloadSubset({})
  observe('released', a.get('x')?.name)
}

async function runOverlappingSubsetHistory(
  { existingOwner, settleNewerFirst, directWrite, sameValue }: OverlapHistory,
  observe: RecordFact,
): Promise<void> {
  const id = `overlapping-fetch-value-${existingOwner}-${settleNewerFirst}-${directWrite}-${sameValue}`
  const older = createDeferred<Array<Item>>()
  const newer = createDeferred<Array<Item>>()
  const initial = { ...shared, name: `Initial` }
  const olderRow = { ...shared, name: `Older` }
  const newerRow = { ...shared, name: sameValue ? `Initial` : `Newer` }
  const manual = { ...shared, name: `Manual` }
  const { collection, queryClient, queryFn } = createOwnershipFixture({
    id,
    results: existingOwner
      ? [[initial], older.promise, newer.promise]
      : [older.promise, newer.promise],
  })
  cleanups.push(() => {
    older.resolve([olderRow])
    newer.resolve([newerRow])
    return Promise.resolve()
  })
  const olderSubset = { where: eq(new IR.PropRef([`category`]), `shared`) }
  const newerSubset = { where: eq(new IR.PropRef([`id`]), `shared`) }
  observe('scope-admission', {
    distinct:
      getLoadSubsetDemandKey(olderSubset) !==
      getLoadSubsetDemandKey(newerSubset),
    initialMatchesOlder: toBooleanPredicate(
      compileSingleRowExpression(olderSubset.where)(initial),
    ),
    olderMatchesOlder: toBooleanPredicate(
      compileSingleRowExpression(olderSubset.where)(olderRow),
    ),
    newerMatchesNewer: toBooleanPredicate(
      compileSingleRowExpression(newerSubset.where)(newerRow),
    ),
  })
  let cut = 0
  const recordRow = () =>
    observe('row:' + cut++, {
      name: collection.get(shared.id)?.name,
      present: collection.has(shared.id),
    })
  if (existingOwner) {
    await collection._sync.loadSubset(olderSubset)
    recordRow()
  }
  const olderLoad = collection._sync.loadSubset(
    existingOwner ? { ...olderSubset, refetch: true } : olderSubset,
  )
  void Promise.resolve(olderLoad).catch(() => undefined)
  const olderStarted = await boundary(
    () => queryFn.mock.calls.length === (existingOwner ? 2 : 1),
  )
  observe('older-started', queryFn.mock.calls.length)
  if (!olderStarted) return

  if (directWrite === `between`) {
    await collection.utils.writeUpdate(manual)
    recordRow()
  }
  const newerLoad = collection._sync.loadSubset(newerSubset)
  void Promise.resolve(newerLoad).catch(() => undefined)
  const newerStarted = await boundary(
    () => queryFn.mock.calls.length === (existingOwner ? 3 : 2),
  )
  observe('newer-started', queryFn.mock.calls.length)
  if (!newerStarted) return
  observe(
    'physical-queries',
    queryClient.getQueryCache().findAll({ queryKey: [id] }).length,
  )
  if (directWrite === `after`) {
    await collection.utils.writeUpdate(manual)
    recordRow()
  }

  const settle = async (owner: `older` | `newer`) => {
    if (owner === `older`) {
      older.resolve([olderRow])
      await olderLoad
    } else {
      newer.resolve([newerRow])
      await newerLoad
    }
    recordRow()
  }
  if (settleNewerFirst) {
    await settle(`newer`)
    await settle(`older`)
  } else {
    await settle(`older`)
    await settle(`newer`)
  }

  const release = (owner: `older` | `newer`) => {
    const subset = owner === `older` ? olderSubset : newerSubset
    collection._sync.unloadSubset(subset)
    if (owner === `older` && existingOwner)
      collection._sync.unloadSubset(subset)
    recordRow()
  }
  if (existingOwner) {
    release(`older`)
    release(`newer`)
  } else {
    release(`newer`)
    release(`older`)
  }

  // Reacquisition starts a new row-ownership lifetime. Only the acquired
  // Query's retained cache is projected; an earlier overlap does not
  // permanently rewrite a different Query entry. This legal neighbor
  // distinguishes continuous-owner precedence from global precedence.
  if (!existingOwner && settleNewerFirst && directWrite === `none`) {
    await collection._sync.loadSubset(olderSubset)
    recordRow()
    observe('older-reacquired-work', queryFn.mock.calls.length)
    collection._sync.unloadSubset(olderSubset)
    recordRow()
    await collection._sync.loadSubset(newerSubset)
    recordRow()
    observe('newer-reacquired-work', queryFn.mock.calls.length)
  }
}

/** The extraction retains all 20 lifetime, 24 cross-Collection order, and
 * seven overlap histories. The driver emits only Collection/cache/work facts;
 * models compute all expectations from authored actions before the check. */
/** A demand that arrives while an older Query fetch is in flight, on a managed
 * SQLite cache. When the startup cache generation rotated, that fetch cannot
 * establish the replacement generation, so the demand starts a fresh fetch.
 * Without rotation the demand may join the old fetch. In both cases a direct
 * write made after the old fetch started keeps its row: the old result cannot
 * replace it, and the fresh result does not claim a row it does not return. */
type PreStartDemandHistory = {
  rotated: boolean
  oldOutcome: 'success' | 'error'
  write: boolean
}
const preStartDemandHistories: Array<PreStartDemandHistory> = [
  true,
  false,
].flatMap((rotated) =>
  (['success', 'error'] as const).flatMap((oldOutcome) =>
    [false, true].map((write) => ({ rotated, oldOutcome, write })),
  ),
)
type PreStartRows = Array<{ id: string; name: string }>
function preStartDemandModel(h: PreStartDemandHistory): Array<Observation> {
  const written: PreStartRows = h.write ? [{ id: `old`, name: `Written` }] : []
  // Without rotation the demand joins the old fetch. A written row wins over
  // its result; an unwritten row takes the old success.
  const oldRows: PreStartRows =
    h.oldOutcome === `success` && !h.write
      ? [{ id: `old`, name: `Old` }]
      : written
  const settledRows = h.rotated
    ? [{ id: `fresh`, name: `Fresh` }, ...written]
    : oldRows
  const rejected = !h.rotated && h.oldOutcome === `error`
  return [
    { checkpoint: `pending`, value: { rows: written, calls: 0 } },
    {
      checkpoint: `settled`,
      value: {
        outcome: rejected ? `rejected:retired fetch failed` : `loaded`,
        rows: [...settledRows].sort((a, b) => a.id.localeCompare(b.id)),
        calls: h.rotated ? 1 : 0,
      },
    },
  ]
}
async function runPreStartDemandHistory(
  h: PreStartDemandHistory,
  observe: RecordFact,
): Promise<void> {
  const id = `pre-start-demand-${h.rotated}-${h.oldOutcome}-${h.write}`
  const driver = new BetterSqlite3SQLiteDriver({ filename: `:memory:` })
  let now = 1_000
  const persistence = createNodeSQLitePersistence({
    database: driver.getDatabase(),
    cacheGenerationClaimTtlMs: 10_000,
    now: () => now,
  })
  const managed = persistence.resolvePersistenceForCollection!({
    collectionId: id,
    mode: `sync-present`,
  })
  const claim = managed.adapter.claimCacheGeneration!.bind(managed.adapter)
  managed.adapter.claimCacheGeneration = async (...args) => {
    const acquired = await claim(...args)
    // Expiry of the old claim makes the next startup rotate the generation.
    if (h.rotated) now = 12_000
    return acquired
  }
  const queryClient = createQueryClient()
  const demandKey = getLoadSubsetDemandKey({ limit: 1 })
  const oldFetchEntered = createDeferred<void>()
  const releaseOldFetch = createDeferred<void>()
  const peer = new QueryObserver(queryClient, {
    queryKey: [id, demandKey],
    queryFn: async () => {
      oldFetchEntered.resolve()
      await releaseOldFetch.promise
      if (h.oldOutcome === `error`) throw new Error(`retired fetch failed`)
      return [{ id: `old`, category: `active`, name: `Old` }]
    },
    retry: false,
  })
  const releasePeer = peer.subscribe(() => {})
  let calls = 0
  const queryFn = vi.fn(() => {
    calls++
    return Promise.resolve([{ id: `fresh`, category: `active`, name: `Fresh` }])
  })
  const queryOptions = queryCollectionOptions<Item>({
    id,
    queryClient,
    queryKey: [id],
    queryFn,
    getKey: (item) => item.id,
    syncMode: `on-demand`,
    startSync: true,
    retry: false,
  })
  const collection = createCollection(
    persistedCollectionOptions<
      Item,
      string | number,
      never,
      QueryCollectionUtils<Item, string | number, Item, unknown>
    >({ ...queryOptions, persistence: managed }),
  )
  cleanups.push(async () => {
    releaseOldFetch.resolve()
    releasePeer()
    await collection.cleanup()
    queryClient.clear()
    driver.close()
  })
  await collection.stateWhenReady()
  await oldFetchEntered.promise
  let outcome: string | undefined
  void Promise.resolve(collection._sync.loadSubset({ limit: 1 })).then(
    () => (outcome = `loaded`),
    (error: unknown) =>
      (outcome = `rejected:${error instanceof Error ? error.message : ``}`),
  )
  for (let turn = 0; turn < 5; turn++)
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  if (h.write)
    await collection.utils.writeInsert({
      id: `old`,
      category: `active`,
      name: `Written`,
    })
  const rowsNow = () =>
    collection.toArray
      .map((row) => ({ id: row.id, name: row.name }))
      .sort((a, b) => a.id.localeCompare(b.id))
  observe(`pending`, { rows: rowsNow(), calls })
  releaseOldFetch.resolve()
  // A demand that never settles is an observation, not a hang: the bounded
  // wait reports `pending`, and the check rejects it.
  for (let turn = 0; turn < 200 && outcome === undefined; turn++)
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  observe(`settled`, { outcome: outcome ?? `pending`, rows: rowsNow(), calls })
}

oracleProperty({
  id: 'query-db.ownership.pre-start-demand',
  law: {
    statement:
      'A later physical fetch may replace and claim a direct row; an earlier fetch or foreign cache edit cannot establish newer source authority.',
    authority:
      'docs/collections/query-collection.md#direct-writes-and-query-sync',
    limits:
      "One managed SQLite Query Collection and one older Query fetch in flight, with the demand joining it; the write is the same Collection's, made after the old fetch started, and one row is involved.",
  },
  owns: [`src/query.ts#queryCollectionOptions`],
  histories: preStartDemandHistories,
  model: preStartDemandModel,
  driver: async (h, observe) => {
    try {
      await runPreStartDemandHistory(h, observe)
    } finally {
      await runCleanups()
    }
  },
  check: (_h, trace, expected) =>
    checkCuts(trace, expected, 'direct fetch order'),
  calibrations: [
    {
      name: `rejects a rotated demand that settles on the old fetch's row`,
      // Rotated, successful old fetch, no write: the first history.
      history: { enumerated: 0 },
      law: 'direct fetch order',
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `settled`
            ? {
                ...entry,
                value: {
                  outcome: `loaded`,
                  rows: [{ id: `old`, name: `Old` }],
                  calls: 0,
                },
              }
            : entry,
        ),
    },
  ],
})
oracleProperty({
  id: 'query-db.ownership.overlap',
  law: {
    statement:
      'Continuously owned overlapping rows take the latest started accepted fetch or direct write; releasing a newer owner does not revert their values.',
    authority:
      'docs/collections/query-collection.md#direct-writes-and-query-sync',
    limits:
      'Two exact predicates, one shared key, seven legal histories with both settlement orders, matching value, and neighboring direct-write positions.',
  },
  owns: [`src/query.ts#queryCollectionOptions`],
  histories: overlapHistories,
  model: overlapModel,
  driver: async (h, observe) => {
    try {
      await runOverlappingSubsetHistory(h, observe)
    } finally {
      await runCleanups()
    }
  },
  check: (_h, trace, expected) =>
    checkCuts(trace, expected, 'overlapping fetch values'),
})

// Each call made during startup retention maintenance has its own acquisition.
// The model counts authored releases, even when the calls reused one options
// object. Only surviving acquisitions can start the shared provider fetch.
const startupRetirementStates = [
  `partial release`,
  `full release`,
  `cleanup`,
] as const

const distinctPartialRelease = `partial release of distinct requests`
const distinctTailRelease = `release of a later distinct request`
const startupSignalAbort = `signal abort before observer admission`
const abortsStartupSignal = (history: StartupRetirementHistory) =>
  history.bySignal && !history.sharedOptions && history.retirement !== `cleanup`

function observesDistinctRelease(history: StartupRetirementHistory) {
  return (
    !history.bySignal &&
    !history.sharedOptions &&
    history.retirement === `partial release`
  )
}

const startupRetirementHistory = fc.record({
  requests: fc.integer({ min: 2, max: 5 }),
  sharedOptions: fc.boolean(),
  keepOne: fc.boolean(),
  releaseTail: fc.boolean(),
  bySignal: fc.boolean(),
  retirement: fc.constantFrom(...startupRetirementStates),
})

type StartupRetirementHistory =
  typeof startupRetirementHistory extends fc.Arbitrary<infer History>
    ? History
    : never

const startupConstructionStates = new WeakMap<
  StartupRetirementHistory,
  ReadonlyArray<string>
>()

function rememberStartupConstruction(
  history: StartupRetirementHistory,
  states: ReadonlyArray<string>,
) {
  startupConstructionStates.set(history, states)
  return history
}

oracleProperty<StartupRetirementHistory, Array<Observation>>({
  id: `query-db.ownership.startup-retirement`,
  law: {
    statement: `An acquisition released during startup retention maintenance rejects with AbortError and cannot start provider work. Cleanup releases all pending acquisitions. Surviving acquisitions of the same demand share one fetch.`,
    authority: `Collection subscription lifecycle acquisition cancellation and the Query DB ownership lifecycle startup retention and per-call ownership contracts.`,
    limits: `A warm Query DB module, one on-demand Collection, until-revalidated metadata, equivalent demands, and release or signal cancellation before observer admission.`,
  },
  owns: [`src/query.ts#queryCollectionOptions`],
  histories: {
    arbitrary: startupRetirementHistory,
    runs: 12,
    fixedSeeds: [2492],
    states: [
      ...startupRetirementStates,
      distinctPartialRelease,
      distinctTailRelease,
      startupSignalAbort,
    ],
    constructed: [
      ...([`full release`, `partial release`] as const).map((retirement) => ({
        name: `${retirement} by signal`,
        enters: [retirement, startupSignalAbort],
        build: (history: StartupRetirementHistory) =>
          rememberStartupConstruction(
            { ...history, bySignal: true, sharedOptions: false, retirement },
            [retirement, startupSignalAbort],
          ),
      })),
      ...startupRetirementStates.map((retirement) => ({
        name: retirement,
        enters: [retirement],
        build: (history: StartupRetirementHistory) =>
          rememberStartupConstruction(
            { ...history, bySignal: false, retirement },
            [retirement],
          ),
      })),
      {
        name: distinctPartialRelease,
        enters: [`partial release`, distinctPartialRelease],
        build: (history) =>
          rememberStartupConstruction(
            {
              ...history,
              bySignal: false,
              sharedOptions: false,
              retirement: `partial release`,
            },
            [`partial release`, distinctPartialRelease],
          ),
      },
      {
        name: distinctTailRelease,
        enters: [
          `partial release`,
          distinctPartialRelease,
          distinctTailRelease,
        ],
        build: (history) =>
          rememberStartupConstruction(
            {
              ...history,
              sharedOptions: false,
              bySignal: false,
              retirement: `partial release`,
              releaseTail: true,
            },
            [`partial release`, distinctPartialRelease, distinctTailRelease],
          ),
      },
    ],
  },
  model(history) {
    const active =
      history.retirement === `partial release`
        ? history.keepOne
          ? 1
          : history.requests - 1
        : 0
    const retired = history.requests - active
    return [
      { checkpoint: `before retirement`, value: 0 },
      { checkpoint: `reach`, value: history.retirement },
      ...(observesDistinctRelease(history)
        ? [
            { checkpoint: `reach`, value: distinctPartialRelease },
            ...(history.releaseTail
              ? [{ checkpoint: `reach`, value: distinctTailRelease }]
              : []),
          ]
        : []),
      ...(abortsStartupSignal(history)
        ? [{ checkpoint: `reach`, value: startupSignalAbort }]
        : []),
      {
        checkpoint: `settlement`,
        value: {
          fulfilled: active,
          aborts: retired,
          outcomes: history.sharedOptions
            ? undefined
            : Array.from({ length: history.requests }, (_, i) =>
                (history.releaseTail ? i >= active : i < retired)
                  ? `AbortError`
                  : `fulfilled`,
              ),
          calls: Number(active > 0),
          ids: active > 0 ? [shared.id] : [],
        },
      },
    ]
  },
  async driver(history, record) {
    // A completed on-demand startup warms the same extension import used by
    // subsequent sync runs, independently of test execution order.
    const warm = createOwnershipFixture({
      id: `warm-startup-module`,
      results: [],
    })
    await warm.collection.preload()
    const id = `startup-retirement`
    const subset = categorySubset(`detail`)
    const key = hashKey([id, getLoadSubsetDemandKey(subset)])
    const { collection, queryFn } = createOwnershipFixture({
      id,
      results: [[shared]],
      setupMetadata: (metadata) =>
        metadata.collection.set(`queryCollection:gc:${key}`, {
          queryHash: key,
          mode: `until-revalidated`,
        }),
    })
    const controllers = Array.from(
      { length: history.requests },
      () => new AbortController(),
    )
    const requests = controllers.map(({ signal }) =>
      history.sharedOptions ? subset : { ...subset, signal },
    )
    const settlements = Promise.allSettled(
      requests.map((request) => collection._sync.loadSubset(request)),
    )
    record(`before retirement`, queryFn.mock.calls.length)
    if (history.retirement === `cleanup`) {
      await collection.cleanup()
      record(`reach`, `cleanup`)
    } else {
      const retired =
        history.retirement === `full release`
          ? requests.length
          : history.keepOne
            ? requests.length - 1
            : 1
      for (const request of history.releaseTail
        ? requests.slice(-retired)
        : requests.slice(0, retired)) {
        if (abortsStartupSignal(history))
          controllers[requests.indexOf(request)]!.abort()
        else collection._sync.unloadSubset(request)
      }
      record(
        `reach`,
        retired === requests.length ? `full release` : `partial release`,
      )
    }
    if (observesDistinctRelease(history)) {
      record(`reach`, distinctPartialRelease)
      if (history.releaseTail) record(`reach`, distinctTailRelease)
    }
    if (
      abortsStartupSignal(history) &&
      controllers.some(({ signal }) => signal.aborted)
    )
      record(`reach`, startupSignalAbort)
    const outcomes = await settlements
    record(`settlement`, {
      fulfilled: outcomes.filter(({ status }) => status === `fulfilled`).length,
      aborts: outcomes.filter(
        (result) =>
          result.status === `rejected` && result.reason?.name === `AbortError`,
      ).length,
      outcomes: history.sharedOptions
        ? undefined
        : outcomes.map((result) =>
            result.status === `fulfilled` ? `fulfilled` : result.reason?.name,
          ),
      calls: queryFn.mock.calls.length,
      ids: rows(collection),
    })
  },
  check(history, trace, expected) {
    const verdict = checkCuts(
      trace,
      expected,
      `startup acquisition cancellation`,
    )
    if (verdict !== pass) return verdict
    const reached = new Set(
      trace
        .filter((entry) => entry.checkpoint === `reach`)
        .map((entry) => entry.value),
    )
    const missing = startupConstructionStates
      .get(history)
      ?.find((state) => !reached.has(state))
    return missing === undefined
      ? pass
      : violation(
          `reach`,
          `constructed history did not enter ${missing}`,
          `startup acquisition cancellation`,
        )
  },
  calibrations: [
    ...startupRetirementStates.map((retirement) => ({
      name: `omits the ${retirement} observation`,
      history: { constructed: retirement },
      law: `startup acquisition cancellation`,
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
    {
      name: `exchanges the released and surviving acquisition outcomes`,
      history: { constructed: distinctPartialRelease },
      law: `startup acquisition cancellation`,
      corrupt: (trace) =>
        trace.map((entry) => {
          if (entry.checkpoint !== `settlement`) return entry
          const settlement = entry.value as { outcomes: Array<string> }
          return {
            ...entry,
            value: {
              ...settlement,
              outcomes: [...settlement.outcomes].reverse(),
            },
          }
        }),
    },
  ],
})

// Cold start keeps the same leases as warm startup. Each cancellation must
// finish while the runtime delivery is still held. The other leases remain
// pending and can share one provider fetch after delivery.
const coldRetirementActions = ['release', 'abort', 'cleanup'] as const
const coldRetirementHistories = coldRetirementActions.flatMap((action) =>
  [1, 2, 3].flatMap((count) =>
    Array.from({ length: action === 'cleanup' ? 1 : count }, (_, index) => ({
      action,
      count,
      index,
    })),
  ),
)

oracleProperty({
  id: 'query-db.ownership.cold-startup-retirement',
  law: {
    statement:
      'Retired acquisitions reject before a held startup runtime is delivered, and surviving acquisitions can still apply one shared fetch.',
    authority:
      'Live-query materialization architecture, Replay participants and failure, and the Query ownership startup-retirement law.',
    limits:
      'One on-demand Collection, held runtime delivery, and up to three distinct acquisitions for the same demand.',
  },
  owns: ['src/query.ts#queryCollectionOptions'],
  histories: {
    enumerated: coldRetirementHistories,
    states: [...coldRetirementActions],
  },
  model({ action, count, index }) {
    const retired = (candidate: number) =>
      action === 'cleanup' || candidate === index
    const outcomes = Array.from({ length: count }, (_, candidate) =>
      retired(candidate) ? 'AbortError' : 'fulfilled',
    )
    const surviving = outcomes.includes('fulfilled')
    return [
      { checkpoint: 'reach', value: action },
      {
        checkpoint: 'while runtime is held',
        value: {
          outcomes: outcomes.map((outcome) =>
            outcome === 'AbortError' ? outcome : 'pending',
          ),
          calls: 0,
        },
      },
      {
        checkpoint: 'after delivery',
        value: {
          outcomes,
          calls: Number(surviving),
          keys: surviving ? [shared.id] : [],
        },
      },
    ]
  },
  async driver({ action, count, index }, observe) {
    vi.resetModules()
    const { queryCollectionOptions: coldOptions } =
      await import('../src/query.js')
    const { createCollection: makeCollection } = await import('@tanstack/db')
    const runtimeRequested = createDeferred<void>()
    const deliverRuntime = createDeferred<void>()
    vi.doMock('../src/query-sync', async (importOriginal) => {
      runtimeRequested.resolve()
      await deliverRuntime.promise
      return importOriginal()
    })
    const queryClient = createQueryClient()
    const queryFn = vi.fn(() => Promise.resolve([shared]))
    const collection = makeCollection(
      coldOptions({
        queryKey: ['cold-startup-retirement'],
        queryClient,
        queryFn,
        getKey: (row) => row.id,
        syncMode: 'on-demand',
      }),
    )
    try {
      collection.startSyncImmediate()
      await runtimeRequested.promise
      const controllers = Array.from(
        { length: count },
        () => new AbortController(),
      )
      const options = controllers.map(({ signal }) => ({ signal }))
      const outcomes = options.map(() => 'pending')
      const loads = options.map(async (request, candidate) => {
        try {
          await collection._sync.loadSubset(request)
          outcomes[candidate] = 'fulfilled'
        } catch (error) {
          outcomes[candidate] =
            error instanceof Error ? error.name : String(error)
        }
      })
      if (action === 'cleanup') await collection.cleanup()
      else if (action === 'abort') controllers[index]!.abort()
      else collection._sync.unloadSubset(options[index]!)
      observe('reach', action)
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      observe('while runtime is held', {
        outcomes: [...outcomes],
        calls: queryFn.mock.calls.length,
      })
      deliverRuntime.resolve()
      await Promise.all(loads)
      observe('after delivery', {
        outcomes,
        calls: queryFn.mock.calls.length,
        keys: [...collection.keys()],
      })
    } finally {
      deliverRuntime.resolve()
      vi.doUnmock('../src/query-sync')
      try {
        await collection.cleanup()
      } finally {
        queryClient.clear()
      }
    }
  },
  check: (_history, trace, expected) =>
    checkCuts(trace, expected, 'cold startup acquisition cancellation'),
})

/**
 * Mounting K distinct on-demand subset live queries against one
 * `queryCollectionOptions({ syncMode: 'on-demand' })` collection must perform
 * O(K) observer-registration and fetch-start bookkeeping rather than O(K^2)
 * full-`observers` scans on every `subscribers:change` or QueryCache fetch event.
 */
type OnDemandSubsetWorkHistory = {
  subsetCount: number
  valueOffset: number
}

type OnDemandSubsetWorkObs = {
  loadedCount: number
  sampleValue: number | undefined
  mapForEachEntries: number
}

const onDemandSubsetWorkStates = [`distinct-on-demand-subsets`] as const

oracleProperty<
  OnDemandSubsetWorkHistory,
  { loadedCount: number; sampleValue: number; maxMapForEachEntries: number }
>({
  id: `ownership-lifecycle.on-demand-subset-work`,
  law: {
    statement: `For every sequence of K distinct on-demand subset live queries mounted on one query-db-collection, each subset loads its exact row while Map.forEach observer-scan iterations stay O(K) rather than O(K^2).`,
    authority: `AGENTS.md Algorithm Efficiency rule and query-db-collection on-demand subset ownership contract.`,
    limits: `K=25..50 distinct single-row eq(id, k) live queries with synchronous-resolving queryFn.`,
  },
  owns: [`src/query.ts#queryCollectionOptions`, `src/query-sync.ts`],
  histories: {
    arbitrary: fc.record({
      subsetCount: fc.integer({ min: 25, max: 50 }),
      valueOffset: fc.integer({ min: 1, max: 20 }),
    }),
    runs: 12,
    fixedSeeds: [20261214],
    states: onDemandSubsetWorkStates,
    constructed: [
      {
        name: `40 distinct on-demand subset live queries`,
        enters: [`distinct-on-demand-subsets`],
        build: (base) => ({ ...base, subsetCount: 40 }),
      },
    ],
  },
  model: (history) => ({
    loadedCount: history.subsetCount,
    sampleValue: history.subsetCount + history.valueOffset,
    // O(K) linear bound across Map.forEach AND QueryCache.find scans.
    maxMapForEachEntries: 8 * history.subsetCount + 40,
  }),
  driver: async (history, observe) => {
    const queryClient = createQueryClient()
    const col = createCollection(
      queryCollectionOptions<{ id: number; v: number }, number>({
        id: `od-work-${history.subsetCount}-${history.valueOffset}`,
        queryKey: (opts) => [
          `od-work-${history.subsetCount}`,
          getLoadSubsetDemandKey(opts),
        ],
        queryClient,
        syncMode: `on-demand`,
        getKey: (row) => row.id,
        queryFn: (ctx) => {
          const where = ctx.meta?.loadSubsetOptions?.where
          const id =
            where &&
            where.type === `func` &&
            where.args[1]?.type === `val` &&
            typeof where.args[1].value === `number`
              ? where.args[1].value
              : 1
          return Promise.resolve([{ id, v: id + history.valueOffset }])
        },
      }),
    )
    const liveQueries: Array<ReturnType<typeof createLiveQueryCollection>> = []
    let mapForEachEntries = 0
    const origForEach = Object.getOwnPropertyDescriptor(
      Map.prototype,
      `forEach`,
    )!
    Object.defineProperty(Map.prototype, `forEach`, {
      ...origForEach,
      value: function (
        this: Map<unknown, unknown>,
        cb: (v: unknown, k: unknown, m: Map<unknown, unknown>) => void,
        thisArg?: unknown,
      ) {
        mapForEachEntries += this.size
        return Reflect.apply(origForEach.value, this, [cb, thisArg])
      },
    })
    const queryCache = queryClient.getQueryCache()
    const origCacheFind = queryCache.find.bind(queryCache)
    queryCache.find = ((filters) => {
      mapForEachEntries += queryCache.getAll().length
      return origCacheFind(filters)
    }) as typeof queryCache.find
    try {
      let allRowsMatch = true
      for (let k = 1; k <= history.subsetCount; k++) {
        const q = createLiveQueryCollection((qb) =>
          qb.from({ r: col }).where(({ r }) => eq(r.id, k)),
        )
        liveQueries.push(q)
        await q.preload()
        const row = q.toArray[0] as { id: number; v: number } | undefined
        if (!row || row.id !== k || row.v !== k + history.valueOffset) {
          allRowsMatch = false
        }
      }
      const loadedCount = allRowsMatch ? col.size : -1
      const sampleValue = col.get(history.subsetCount)?.v
      observe(`reach`, `distinct-on-demand-subsets`)
      observe(`result`, {
        loadedCount,
        sampleValue,
        mapForEachEntries,
      } satisfies OnDemandSubsetWorkObs)
    } finally {
      queryCache.find = origCacheFind
      Object.defineProperty(Map.prototype, `forEach`, origForEach)
      for (const q of liveQueries) await q.cleanup()
      await col.cleanup()
      queryClient.clear()
    }
  },
  check: (_history, trace, expected) => {
    const entry = trace.find((item) => item.checkpoint === `result`)
    if (!entry) {
      return violation(`result`, `missing result`, `on-demand subset rows`)
    }
    const actual = entry.value as OnDemandSubsetWorkObs
    if (
      actual.loadedCount !== expected.loadedCount ||
      actual.sampleValue !== expected.sampleValue
    ) {
      return violation(
        `result.rows`,
        `expected loadedCount=${expected.loadedCount}, sampleValue=${expected.sampleValue}, got ${JSON.stringify(actual)}`,
        `on-demand subset rows`,
      )
    }
    if (actual.mapForEachEntries > expected.maxMapForEachEntries) {
      return violation(
        `result.mapForEachEntries`,
        `expected at most ${expected.maxMapForEachEntries} Map.forEach entries, observed ${actual.mapForEachEntries}`,
        `on-demand subset linear work`,
      )
    }
    return pass
  },
  calibrations: [
    {
      name: `rejects missing loaded subset rows`,
      history: { constructed: `40 distinct on-demand subset live queries` },
      law: `on-demand subset rows`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `result`
            ? {
                ...entry,
                value: {
                  ...(entry.value as OnDemandSubsetWorkObs),
                  loadedCount: 0,
                },
              }
            : entry,
        ),
    },
    {
      name: `rejects quadratic observer scans`,
      history: { constructed: `40 distinct on-demand subset live queries` },
      law: `on-demand subset linear work`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `result`
            ? {
                ...entry,
                value: {
                  ...(entry.value as OnDemandSubsetWorkObs),
                  mapForEachEntries: 5000,
                },
              }
            : entry,
        ),
    },
  ],
})

// A refused on-demand subset admission rolls back only the attempt. The
// observer that failed to subscribe is removed, and the subset keeps what it
// held before the attempt: a persisted retention marker, row owners, stored
// rows, and any Query data still cached. A later request for that subset
// must fetch when no current Query data is cached, and its Collection must
// receive the Query's later updates, also when the refused acquisition was
// never released and the same subset is requested again. A peer subset that
// still acquires a shared row keeps its owner through the refusal.
//
// The driver builds either a plain on-demand Query Collection or a persisted
// one with the ownership fixture, then requests a detail subset through a
// live query. A QueryCache listener throws once, on the next `observerAdded`,
// so the new observer's subscribe throws. Each state is entered by a
// production probe: the Query data before the refusal, the marker in storage,
// and the shared row's owner count. The model predicts the state at every
// checkpoint from the history alone. Calibrations replace one checkpoint with
// a wrong value that the named law must reject.

type RefusalScenario =
  | `plain-empty`
  | `plain-cached`
  | `persisted-empty`
  | `persisted-cached`
  | `persisted-retained`

type RefusalHistory = {
  rowId: number
  scenario: RefusalScenario
  // A peer subset acquires the shared row and stays requested.
  peer: boolean
  // A stale Query refetches when an observer attaches.
  stale: boolean
  // Whether the refused acquisition is released before the re-request.
  release: boolean
}

type RefusalRoll = {
  markers: number
  owners: { detail: number; shared: number }
  rows: Array<string>
  // Whether the detail Query still holds data in the Query cache.
  cached: boolean
}

function retentionOwnerCount(value: unknown): number {
  if (typeof value !== `object` || value === null) return 0
  const { queryCollection } = value as { queryCollection?: unknown }
  if (typeof queryCollection !== `object` || queryCollection === null) return 0
  const { owners } = queryCollection as { owners?: unknown }
  return typeof owners === `object` && owners !== null
    ? Object.keys(owners).length
    : 0
}

// The persisted state, or for a plain Collection only its in-memory rows.
function refusalRoll(
  storage: ReturnType<typeof createOwnershipStorage> | undefined,
  collection: { toArray: ReadonlyArray<Item> },
): Omit<RefusalRoll, `cached`> {
  if (storage === undefined) {
    return {
      markers: 0,
      owners: { detail: 0, shared: 0 },
      rows: collection.toArray.map((row) => row.id).sort(),
    }
  }
  const state = storage.snapshot()
  return {
    markers: state.collectionMetadata.size,
    owners: {
      detail: retentionOwnerCount(state.rowMetadata.get(`detail`)),
      shared: retentionOwnerCount(state.rowMetadata.get(`shared`)),
    },
    rows: [...state.rows.keys()].map(String).sort(),
  }
}

// Query data that holds the detail row, or undefined for any other data.
function detailRows(data: unknown): Array<Item> | undefined {
  return Array.isArray(data) && data.some((row: Item) => row.id === `detail`)
    ? data
    : undefined
}

// Lets Query Core's scheduled notifications and the Collection's application
// run. Each turn yields once to the event loop with no delay, so the number of
// turns, not a clock, decides what has settled.
async function flushScheduled(): Promise<void> {
  for (let turn = 0; turn < 10; turn++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }
}

// A plain on-demand Query Collection: no persisted retention, so a released
// subset keeps only its Query data and the rows that other subsets still own.
function createPlainOnDemandFixture(id: string) {
  const queryClient = createQueryClient()
  const providerRows = [shared, detailOnly]
  const queryFn = vi.fn((context: QueryFunctionContext) =>
    Promise.resolve(
      selectOwnershipRows(providerRows, context.meta?.loadSubsetOptions ?? {}),
    ),
  )
  const collection = createCollection(
    queryCollectionOptions<Item>({
      id,
      queryClient,
      queryFn,
      queryKey: (opts) => [id, getLoadSubsetDemandKey(opts)],
      getKey: (item) => item.id,
      syncMode: `on-demand`,
    }),
  )
  return { collection, queryClient, queryFn }
}

oracleProperty<
  RefusalHistory,
  {
    before: RefusalRoll
    afterRefusal: RefusalRoll
    afterRefusedCleanup?: RefusalRoll
    rejected: boolean
    reacquireFetch: boolean | `either`
    reacquire: { retryLoaded: boolean; rows: Array<string> }
    afterUpdate: { detailName: string | null }
    afterCleanup: { observers: number }
  }
>({
  id: `query-db.refused-subset-subscription-rollback`,
  law: {
    statement: `When a Query Cache listener throws synchronously during on-demand subset observer subscription, the acquisition rejects with the original error, rolls back the partial observer registration so same-key reacquisition succeeds, and cleanup leaves zero observers attached. The refusal leaves the subset's persisted retention marker, row owners, stored rows, and cached Query data as they were before the attempt. A reacquisition of that subset fetches when no current Query data is cached, and its Collection receives the Query's later updates, including when the refused acquisition was not released.`,
    authority: `packages/query-db-collection sync-run ownership and refusal rollback rules; docs/collections/query-collection.md, retained persisted ownership ("reacquiring a subset projects that Query's retained cache entry"; "a narrower scope with retained persisted ownership makes an exact-scope queryFn call to revalidate its rows and owners").`,
    limits: `One-shot QueryCache observerAdded refusal, one detail subset of two rows, plain and persisted on-demand Query Collections, and at most one peer subset that holds the shared row. Other refused observerAdded positions, several concurrent detail subsets, and a refusal during a fetch already in flight are not generated.`,
  },
  owns: [`src/query-sync.ts`, `src/query.ts`],
  histories: {
    arbitrary: fc.record({
      rowId: fc.integer({ min: 1, max: 20 }),
      scenario: fc.constantFrom(
        `plain-empty`,
        `plain-cached`,
        `persisted-empty`,
        `persisted-cached`,
        `persisted-retained`,
      ),
      peer: fc.boolean(),
      stale: fc.boolean(),
      release: fc.boolean(),
    }),
    runs: 10,
    fixedSeeds: [20261215],
    states: [
      `observer-added-throws-once`,
      `cached-subset-refused`,
      `retained-subset-refused`,
      `peer-owned-subset-refused`,
    ],
    constructed: [
      {
        name: `one-shot observerAdded throw rolls back partial subset observer`,
        enters: [`observer-added-throws-once`],
        build: (base): RefusalHistory => ({
          ...base,
          rowId: 1,
          scenario: `plain-empty`,
          peer: false,
          stale: false,
          release: true,
        }),
      },
      {
        name: `cached subset refusal keeps Query data and later updates`,
        enters: [`cached-subset-refused`],
        build: (base): RefusalHistory => ({
          ...base,
          rowId: 1,
          scenario: `plain-cached`,
          peer: false,
          stale: false,
          release: true,
        }),
      },
      {
        name: `cached subset refusal kept requested keeps later updates`,
        enters: [`cached-subset-refused`],
        build: (base): RefusalHistory => ({
          ...base,
          rowId: 1,
          scenario: `plain-cached`,
          peer: false,
          stale: false,
          release: false,
        }),
      },
      {
        name: `stale plain cached subset refusal released keeps later updates`,
        enters: [`cached-subset-refused`],
        build: (base): RefusalHistory => ({
          ...base,
          rowId: 1,
          scenario: `plain-cached`,
          peer: false,
          stale: true,
          release: true,
        }),
      },
      {
        name: `stale cached subset refusal kept requested keeps later updates`,
        enters: [`cached-subset-refused`],
        build: (base): RefusalHistory => ({
          ...base,
          rowId: 1,
          scenario: `plain-cached`,
          peer: false,
          stale: true,
          release: false,
        }),
      },
      {
        name: `persisted stale cached subset refusal keeps later updates`,
        enters: [`cached-subset-refused`],
        build: (base): RefusalHistory => ({
          ...base,
          rowId: 1,
          scenario: `persisted-cached`,
          peer: false,
          stale: true,
          release: true,
        }),
      },
      {
        name: `retained subset refusal keeps persisted marker and owners`,
        enters: [`retained-subset-refused`],
        build: (base): RefusalHistory => ({
          ...base,
          rowId: 1,
          scenario: `persisted-retained`,
          peer: false,
          stale: false,
          release: true,
        }),
      },
      {
        name: `retained subset refusal kept requested keeps persisted marker`,
        enters: [`retained-subset-refused`],
        build: (base): RefusalHistory => ({
          ...base,
          rowId: 1,
          scenario: `persisted-retained`,
          peer: false,
          stale: false,
          release: false,
        }),
      },
      {
        name: `peer-owned retained subset refusal keeps the shared owner`,
        enters: [`peer-owned-subset-refused`],
        build: (base): RefusalHistory => ({
          ...base,
          rowId: 1,
          scenario: `persisted-retained`,
          peer: true,
          stale: false,
          release: true,
        }),
      },
    ],
  },
  model: (history) => {
    const persisted = history.scenario.startsWith(`persisted`)
    const held =
      history.scenario !== `plain-empty` &&
      history.scenario !== `persisted-empty`
    const detail = persisted && held
    const cached =
      history.scenario === `plain-cached` ||
      history.scenario === `persisted-cached`
    const roll: RefusalRoll = persisted
      ? {
          markers: held ? 1 : 0,
          owners: {
            detail: detail ? 1 : 0,
            shared: (held ? 1 : 0) + (history.peer ? 1 : 0),
          },
          rows: [
            ...(detail ? [`detail`] : []),
            ...(held || history.peer ? [`shared`] : []),
          ],
          cached,
        }
      : {
          markers: 0,
          owners: { detail: 0, shared: 0 },
          rows: history.peer ? [`shared`] : [],
          cached,
        }
    return {
      before: roll,
      afterRefusal: roll,
      afterRefusedCleanup: history.release ? roll : undefined,
      rejected: true,
      // Cached Query data may serve a fresh re-request; no data, or stale data, forces a fetch.
      reacquireFetch:
        history.scenario.endsWith(`cached`) && !history.stale ? `either` : true,
      reacquire: { retryLoaded: true, rows: [`detail`, `shared`] },
      afterUpdate: { detailName: `Updated` },
      afterCleanup: { observers: 0 },
    }
  },
  driver: async (history, observe) => {
    const id = `refuse-sub-${history.rowId}`
    const persisted = history.scenario.startsWith(`persisted`)
    const retained = history.scenario === `persisted-retained`
    const holdsPrior =
      history.scenario !== `plain-empty` &&
      history.scenario !== `persisted-empty`
    const storage = createOwnershipStorage()
    const fixture = persisted
      ? createPersistedOwnershipFixture(
          id,
          storage,
          [shared, detailOnly],
          `on-demand`,
        )
      : createPlainOnDemandFixture(id)
    const { collection, queryClient, queryFn } = fixture
    if (history.stale) {
      queryClient.setDefaultOptions({
        queries: {
          gcTime: Number.POSITIVE_INFINITY,
          retry: false,
          staleTime: 0,
        },
      })
    }
    const cache = queryClient.getQueryCache()
    // The refusal keeps cached Query data as it was before the attempt, so the
    // roll records whether the detail Query still holds data.
    const roll = (): RefusalRoll => ({
      ...refusalRoll(persisted ? storage : undefined, collection),
      cached: cache
        .findAll({ queryKey: [id] })
        .some((query) => detailRows(query.state.data) !== undefined),
    })
    const live: Array<{ cleanup: () => Promise<void> }> = []
    const subset = (categories: Array<string>) => {
      const query = createLiveQueryCollection((qb) =>
        qb
          .from({ r: collection })
          .where(({ r }) => inArray(r.category, categories)),
      )
      live.push(query)
      return query
    }
    const injected = new Error(`refused observerAdded`)
    let armed = false
    const unsubscribe = cache.subscribe((event) => {
      if (armed && event.type === `observerAdded`) {
        armed = false
        observe(`reach`, `observer-added-throws-once`)
        throw injected
      }
    })
    try {
      const peer = history.peer ? subset([`shared`]) : undefined
      if (peer) await peer.preload()
      if (holdsPrior) {
        const first = subset([`shared`, `detail`])
        await first.preload()
        live.splice(live.indexOf(first), 1)
        await first.cleanup()
      }
      if (retained) {
        for (const query of cache.findAll({ queryKey: [id] })) {
          if (detailRows(query.state.data)) cache.remove(query)
        }
      }
      const holdsData = cache
        .findAll({ queryKey: [id] })
        .some((query) => detailRows(query.state.data) !== undefined)
      const before = roll()
      observe(`before`, before)
      if (holdsData) observe(`reach`, `cached-subset-refused`)
      if (before.markers > 0 && !holdsData)
        observe(`reach`, `retained-subset-refused`)
      if (before.owners.shared >= 2)
        observe(`reach`, `peer-owned-subset-refused`)

      armed = true
      const refused = subset([`shared`, `detail`])
      let rejected = false
      try {
        await refused.preload()
      } catch (error) {
        rejected = error === injected
      }
      observe(`rejected`, rejected)
      observe(`afterRefusal`, roll())
      if (history.release) {
        await refused.cleanup()
        observe(`afterRefusedCleanup`, roll())
      }

      // The re-request is observed through microtasks only, so no scheduled
      // Query Core turn runs between its settlement and the later update. The
      // race yields 'idle' when a bounded number of microtask turns pass
      // without settlement, which is how a re-request that never fetches shows.
      const callsBefore = queryFn.mock.calls.length
      const retry = subset([`shared`, `detail`])
      const retried = retry.preload().then(
        () => `loaded`,
        () => `failed`,
      )
      const outcome = await Promise.race([
        retried,
        (async () => {
          for (let turn = 0; turn < 50; turn++) await Promise.resolve()
          return `idle`
        })(),
      ])
      const fetched = queryFn.mock.calls.length > callsBefore
      observe(`reacquireFetch`, fetched)
      const retryLoaded = outcome === `loaded`
      observe(`reacquire`, {
        retryLoaded,
        rows: collection.toArray.map((row) => row.id).sort(),
      })

      if (retryLoaded) {
        for (const query of cache.findAll({ queryKey: [id] })) {
          const updated = detailRows(query.state.data)
          if (updated) {
            queryClient.setQueryData(
              query.queryKey,
              updated.map((row) =>
                row.id === `detail` ? { ...row, name: `Updated` } : row,
              ),
            )
          }
        }
        await flushScheduled()
      }
      observe(`afterUpdate`, {
        detailName: collection.get(`detail`)?.name ?? null,
      })

      for (const query of live.splice(0).reverse()) await query.cleanup()
      await collection.cleanup()
      observe(`afterCleanup`, {
        observers: cache
          .getAll()
          .reduce((sum, query) => sum + query.getObserversCount(), 0),
      })
    } finally {
      unsubscribe()
      queryClient.clear()
    }
  },
  check: (_history, trace, expected) => {
    const at = (checkpoint: string): unknown =>
      trace.find((entry) => entry.checkpoint === checkpoint)?.value
    const rollback = `subset refusal rollback`
    const reacquisition = `refused subset reacquisition`
    const update = `refused subset query update`
    return (
      differs(`before`, rollback, at(`before`), expected.before) ??
      differs(`rejected`, rollback, at(`rejected`), expected.rejected) ??
      differs(
        `afterRefusal`,
        rollback,
        at(`afterRefusal`),
        expected.afterRefusal,
      ) ??
      (expected.afterRefusedCleanup === undefined
        ? undefined
        : differs(
            `afterRefusedCleanup`,
            rollback,
            at(`afterRefusedCleanup`),
            expected.afterRefusedCleanup,
          )) ??
      (expected.reacquireFetch === `either`
        ? undefined
        : differs(
            `reacquireFetch`,
            reacquisition,
            at(`reacquireFetch`),
            expected.reacquireFetch,
          )) ??
      differs(
        `reacquire`,
        reacquisition,
        at(`reacquire`),
        expected.reacquire,
      ) ??
      differs(`afterUpdate`, update, at(`afterUpdate`), expected.afterUpdate) ??
      differs(
        `afterCleanup`,
        rollback,
        at(`afterCleanup`),
        expected.afterCleanup,
      ) ??
      pass
    )
  },
  calibrations: [
    {
      name: `rejects a refusal that removes the cached detail Query`,
      history: {
        constructed: `cached subset refusal keeps Query data and later updates`,
      },
      law: `subset refusal rollback`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `afterRefusal`
            ? {
                ...entry,
                value: { ...(entry.value as RefusalRoll), cached: false },
              }
            : entry,
        ),
    },
    {
      name: `rejects leaked observer after refused observerAdded`,
      history: {
        constructed: `one-shot observerAdded throw rolls back partial subset observer`,
      },
      law: `subset refusal rollback`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `afterCleanup`
            ? { ...entry, value: { observers: 1 } }
            : entry,
        ),
    },
    {
      name: `rejects a retained marker that the refusal removes`,
      history: {
        constructed: `retained subset refusal keeps persisted marker and owners`,
      },
      law: `subset refusal rollback`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `afterRefusal`
            ? {
                ...entry,
                value: {
                  markers: 0,
                  owners: { detail: 0, shared: 0 },
                  rows: [],
                },
              }
            : entry,
        ),
    },
    {
      name: `rejects a peer owner that the refusal removes`,
      history: {
        constructed: `peer-owned retained subset refusal keeps the shared owner`,
      },
      law: `subset refusal rollback`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `afterRefusal`
            ? {
                ...entry,
                value: {
                  markers: 1,
                  owners: { detail: 1, shared: 1 },
                  rows: [`detail`, `shared`],
                },
              }
            : entry,
        ),
    },
    {
      name: `rejects a re-request that never fetches after a refused admission`,
      history: {
        constructed: `one-shot observerAdded throw rolls back partial subset observer`,
      },
      law: `refused subset reacquisition`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `reacquireFetch`
            ? { ...entry, value: false }
            : entry.checkpoint === `reacquire`
              ? { ...entry, value: { retryLoaded: false, rows: [] } }
              : entry,
        ),
    },
    {
      name: `rejects a cached observer that drops the later Query update`,
      history: {
        constructed: `cached subset refusal keeps Query data and later updates`,
      },
      law: `refused subset query update`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `afterUpdate`
            ? { ...entry, value: { detailName: `Detail` } }
            : entry,
        ),
    },
    {
      name: `rejects a released stale cached observer that drops the later Query update`,
      history: {
        constructed: `stale plain cached subset refusal released keeps later updates`,
      },
      law: `refused subset query update`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `afterUpdate`
            ? { ...entry, value: { detailName: `Detail` } }
            : entry,
        ),
    },
    {
      name: `rejects a kept cached observer that drops the later Query update`,
      history: {
        constructed: `cached subset refusal kept requested keeps later updates`,
      },
      law: `refused subset query update`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `afterUpdate`
            ? { ...entry, value: { detailName: `Detail` } }
            : entry,
        ),
    },
  ],
})
oracleProperty({
  id: 'query-db.ownership.direct-lifetime',
  law: {
    statement:
      'Direct delete ends fetched ownership; reinsert/upsert starts an unowned lifetime, while update preserves existing claims.',
    authority:
      'docs/collections/query-collection.md#direct-writes-and-query-sync',
    limits:
      'One key, one/two subset claims, optional metadata, and the five documented direct lifetime operations.',
  },
  owns: [`src/query.ts#queryCollectionOptions`],
  histories: lifetimeHistories,
  model: lifetimeModel,
  driver: async (h, observe) => {
    try {
      await runDirectRowLifetimeHistory(h, observe)
    } finally {
      await runCleanups()
    }
  },
  check: (_h, trace, expected) =>
    checkCuts(trace, expected, 'direct row lifetime'),
})
oracleProperty({
  id: 'query-db.ownership.direct-order',
  law: {
    statement:
      'A later physical fetch may replace and claim a direct row; an earlier fetch or foreign cache edit cannot establish newer source authority.',
    authority:
      'docs/collections/query-collection.md#direct-writes-and-query-sync',
    limits:
      'Two on-demand Collections share one exact Query; one extra same/other key write, optional cache edit and final refetch. After a cache edit, the acquisition may revalidate or not (docs/collections/query-collection.md: "may instead revalidate on acquisition"); the check accepts one or no refetch there and still rejects two or more.',
  },
  owns: [`src/query.ts#queryCollectionOptions`],
  histories: directOrderHistories,
  model: directOrderModel,
  driver: async (h, observe) => {
    try {
      await runDirectWriteOrderHistory(h, observe)
    } finally {
      await runCleanups()
    }
  },
  check: (_h, trace, expected) =>
    checkCuts(
      permitRevalidation(trace, expected),
      expected,
      'direct fetch order',
    ),
  calibrations: [
    {
      name: `rejects two refetches after a cache edit`,
      history: { enumerated: 2 },
      law: 'direct fetch order',
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `acquisition-work`
            ? {
                ...entry,
                value: {
                  before: (entry.value as { before: number }).before,
                  after: (entry.value as { before: number }).before + 2,
                },
              }
            : entry,
        ),
    },
    {
      name: `rejects a cache edit that reaches rows before the revalidation lands`,
      // The first revalidating history: write-first, no later write, cache edit.
      history: { enumerated: 2 },
      law: 'direct fetch order',
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `pending`
            ? { ...entry, value: { x: `Local cache edit`, y: undefined } }
            : entry,
        ),
    },
  ],
})

/** A peer Collection's direct write patches the shared Query cache. The
 * acquiring Collection holds no direct row of its own, so the peer's cache
 * patch is a foreign cache edit: it cannot reach its rows before the server
 * result of its own acquisition lands. The peer keeps its own rows. */
// The peer writes a row that the cached result already holds (`existing`), or
// inserts a key that the cached result lacks (`new`). An unedited cached server
// row is a server result, so it may show before the acquisition lands; the
// peer's patch may not.
type ForeignPatchHistory = { peerKey: 'existing' | 'new' }
const foreignPatchHistories: Array<ForeignPatchHistory> = [
  { peerKey: 'existing' },
  { peerKey: 'new' },
]
function foreignPatchModel(h: ForeignPatchHistory): Array<Observation> {
  // An existing-key peer write patches a row the acquisition must refetch, so
  // its acquisition has a real pending state: the peer's patch is not visible.
  // A new-key peer write leaves the cached row unedited, and the acquisition
  // may or may not refetch: there is no pending state to observe, and `x` at
  // `acquired` is an allowed set (see permitNewKeyAcquisition).
  if (h.peerKey === 'new')
    return [{ checkpoint: 'acquired', value: { x: 'Server 2', z: undefined } }]
  return [
    { checkpoint: 'pending', value: { x: undefined, z: undefined } },
    { checkpoint: 'acquired', value: { x: 'Server 2', z: undefined } },
  ]
}
/** For a new-key peer write, the acquisition may keep the unedited cached row
 * (`Server 1`) or refetch (`Server 2`). The docs state no choice, so both are
 * accepted and `z` must stay absent. Other values still differ. */
function permitNewKeyAcquisition(
  trace: ReadonlyArray<Observation>,
  expected: ReadonlyArray<Observation>,
): Array<Observation> {
  return trace.map((entry) => {
    if (entry.checkpoint !== `acquired`) return entry
    const value = entry.value as { x: unknown; z: unknown }
    const allowed =
      value.z === undefined &&
      (value.x === `Server 1` || value.x === `Server 2`)
    const want = expected.find((e) => e.checkpoint === `acquired`)
    return allowed && want !== undefined
      ? { ...entry, value: want.value }
      : entry
  })
}
async function runForeignPatchHistory(
  { peerKey }: ForeignPatchHistory,
  observe: RecordFact,
): Promise<void> {
  type Row = { id: string; name: string }
  const queryClient = createQueryClient()
  const queryKey = [`foreign-patch-pending`]
  let requestNumber = 0
  const revalidation = createDeferred<Array<Row>>()
  let holdNextRequest = false
  const queryFn = vi.fn(() => {
    const name = ++requestNumber === 1 ? `Server 1` : `Server 2`
    if (holdNextRequest) {
      holdNextRequest = false
      return revalidation.promise
    }
    return Promise.resolve([{ id: `x`, name }])
  })
  const makeCollection = (id: string) =>
    createCollection(
      queryCollectionOptions<Row>({
        id,
        queryClient,
        queryKey,
        queryFn,
        getKey: (row) => row.id,
        syncMode: `on-demand`,
        staleTime: Infinity,
        startSync: true,
      }),
    )
  const peer = makeCollection(`foreign-patch-peer`)
  const a = makeCollection(`foreign-patch-acquirer`)
  cleanups.push(async () => {
    revalidation.resolve([{ id: `x`, name: `Server 2` }])
    await Promise.all([a.cleanup(), peer.cleanup()])
    queryClient.clear()
  })
  await peer._sync.loadSubset({})
  if (peerKey === `existing`) {
    await peer.utils.writeUpdate({ id: `x`, name: `Peer write` })
  } else {
    await peer.utils.writeInsert({ id: `z`, name: `Peer write` })
  }
  const callsBeforeAcquisition = queryFn.mock.calls.length
  holdNextRequest = true
  const acquisition = a._sync.loadSubset({})
  // Only an existing-key write leaves a pending state to observe: the new-key
  // acquisition may complete without a request.
  if (peerKey === `existing`) {
    await boundary(
      () => queryFn.mock.calls.length === callsBeforeAcquisition + 1,
    )
    for (let turn = 0; turn < 5; turn++)
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    observe('pending', { x: a.get('x')?.name, z: a.get('z')?.name })
  }
  holdNextRequest = false
  revalidation.resolve([{ id: `x`, name: `Server 2` }])
  await acquisition
  observe('acquired', { x: a.get('x')?.name, z: a.get('z')?.name })
}

oracleProperty({
  id: 'query-db.ownership.foreign-patch-pending',
  law: {
    statement:
      'A later physical fetch may replace and claim a direct row; an earlier fetch or foreign cache edit cannot establish newer source authority.',
    authority:
      'docs/collections/query-collection.md#direct-writes-and-query-sync',
    limits:
      'Two on-demand Collections share one exact Query; the peer writes one row, existing or new, before the acquisition. An existing-key acquisition is observed while its server result is pending. For a new key there is no pending state; the acquired row may be the unedited cached `Server 1` or a refetched `Server 2`, both accepted, and the peer row must stay absent. "Written" in this law means the own writes of the acquiring Collection: another Collection\'s local cache edit alone has no server-result authority for that scope (docs/collections/query-collection.md, Direct writes and Query sync), so a write by the peer leaves the server result standing here.',
  },
  owns: [`src/query.ts#queryCollectionOptions`],
  histories: foreignPatchHistories,
  model: foreignPatchModel,
  driver: async (h, observe) => {
    try {
      await runForeignPatchHistory(h, observe)
    } finally {
      await runCleanups()
    }
  },
  check: (h, trace, expected) =>
    checkCuts(
      h.peerKey === `new` ? permitNewKeyAcquisition(trace, expected) : trace,
      expected,
      'direct fetch order',
    ),
  calibrations: [
    {
      name: `rejects a new-key peer row that reaches the acquisition`,
      history: { enumerated: 1 },
      law: 'direct fetch order',
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `acquired`
            ? { ...entry, value: { x: `Server 2`, z: `Peer write` } }
            : entry,
        ),
    },
    {
      name: `rejects a peer cache patch that reaches rows before the acquisition lands`,
      history: { enumerated: 0 },
      law: 'direct fetch order',
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `pending`
            ? { ...entry, value: { x: `Peer write`, z: undefined } }
            : entry,
        ),
    },
  ],
})

/** The docs settle this: "A fresh persisted Collection instance cannot recover
 * the order of a stored direct write and a retained Query cache row with the
 * same key, whether the row has a subset owner or not. It refetches that Query
 * when the subset is acquired, then applies the new server result. The earlier
 * direct write still starts no request by itself." (docs/collections/
 * query-collection.md, Direct Writes and Query Sync.) The history stores a
 * direct write, leaves its Query retained in the cache, and starts a fresh
 * instance over the same storage. */
type FreshCollisionHistory = { directName: `Direct` | `Hand written` }
const freshCollisionHistories: Array<FreshCollisionHistory> = [
  { directName: `Direct` },
  { directName: `Hand written` },
]
function freshCollisionModel(_h: FreshCollisionHistory): Array<Observation> {
  return [
    // The stored direct write starts no request: only the first instance's fetch.
    { checkpoint: `before`, value: { calls: 1 } },
    { checkpoint: `acquired`, value: { calls: 2, x: `Server 2` } },
  ]
}
async function runFreshCollisionHistory(
  { directName }: FreshCollisionHistory,
  observe: RecordFact,
): Promise<void> {
  type Row = { id: string; category: string; name: string }
  const id = `fresh-collision-${directName.replace(/ /g, `-`)}`
  const queryClient = createQueryClient()
  // Node SQLite persistence: its capability scans persisted rows, which the
  // collision check needs. Both instances share one database.
  const driver = new BetterSqlite3SQLiteDriver({ filename: `:memory:` })
  cleanups.push(async () => {
    driver.close()
  })
  const persistence = createNodeSQLitePersistence({
    database: driver.getDatabase(),
  })
  let provider: Array<Row> = [{ id: `x`, category: `shared`, name: `Server 1` }]
  const queryFn = vi.fn(() => Promise.resolve(structuredClone(provider)))
  const instance = () => {
    const queryOptions = queryCollectionOptions<Row>({
      id,
      queryClient,
      // The subset's own Query, so a fresh instance finds the cached row.
      queryKey: (opts) => [id, getLoadSubsetDemandKey(opts)],
      queryFn,
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      startSync: true,
      // Fresh, so only the collision can start the refetch.
      staleTime: Number.POSITIVE_INFINITY,
      retry: false,
    })
    return createCollection(
      persistedCollectionOptions<
        Row,
        string | number,
        never,
        QueryCollectionUtils<Row, string | number, Row, unknown>
      >({
        ...queryOptions,
        persistence: persistence.resolvePersistenceForCollection!({
          collectionId: id,
          mode: `sync-present`,
        }),
      }),
    )
  }
  const first = instance()
  cleanups.push(async () => {
    await first.cleanup().catch(() => undefined)
    queryClient.clear()
  })
  await first._sync.loadSubset({})
  await first.utils.writeUpdate({
    id: `x`,
    category: `shared`,
    name: directName,
  })
  // The first instance stops; the stored direct row remains in storage.
  await first.cleanup()
  // The retained Query row the fresh instance finds in the cache.
  const cachedKey = [id, getLoadSubsetDemandKey({})]
  if (queryClient.getQueryData(cachedKey) === undefined)
    queryClient.setQueryData(cachedKey, [
      { id: `x`, category: `shared`, name: `Server 1` },
    ])
  // The provider's next answer differs from the stored and cached rows.
  provider = [{ id: `x`, category: `shared`, name: `Server 2` }]
  const fresh = instance()
  cleanups.push(async () => {
    await fresh.cleanup().catch(() => undefined)
  })
  await fresh.stateWhenReady()
  observe(`before`, { calls: queryFn.mock.calls.length })
  await fresh._sync.loadSubset({})
  observe(`acquired`, {
    calls: queryFn.mock.calls.length,
    x: fresh.get(`x`)?.name,
  })
}

oracleProperty({
  id: 'query-db.ownership.fresh-persisted-collision',
  law: {
    statement:
      'A fresh persisted Collection refetches a Query whose retained row collides with a stored direct write when the subset is acquired, then applies the new server result; the earlier direct write starts no request by itself.',
    authority:
      'docs/collections/query-collection.md, Direct Writes and Query Sync: "A fresh persisted Collection instance cannot recover the order of a stored direct write and a retained Query cache row with the same key ... It refetches that Query when the subset is acquired, then applies the new server result."',
    limits:
      'One key, one stored direct write, one retained Query row, a fresh instance over the same storage and QueryClient, and one subset acquisition. Subset owners beyond the single retained row and multi-row collisions are not generated.',
  },
  owns: [`src/query.ts#queryCollectionOptions`, `src/query-sync.ts`],
  histories: freshCollisionHistories,
  model: freshCollisionModel,
  driver: async (h, observe) => {
    try {
      await runFreshCollisionHistory(h, observe)
    } finally {
      await runCleanups()
    }
  },
  check: (_h, trace, expected) =>
    checkCuts(trace, expected, 'fresh persisted collision'),
  calibrations: [
    {
      name: `rejects a fresh instance that keeps the colliding cached row`,
      history: { enumerated: 0 },
      law: 'fresh persisted collision',
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `acquired`
            ? { ...entry, value: { calls: 1, x: `Server 1` } }
            : entry,
        ),
    },
  ],
})
