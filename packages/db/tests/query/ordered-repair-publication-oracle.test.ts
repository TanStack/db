import fc from 'fast-check'
import { vi } from 'vitest'
import { createCollection } from '../../src/collection/index.js'
import { CollectionSubscription } from '../../src/collection/subscription.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { createDeferred } from '../../src/deferred.js'
import { localOnlyCollectionOptions } from '../../src/local-only.js'
import {
  createLiveQueryCollection,
  eq,
  isUndefined,
  not,
} from '../../src/query/index.js'
import { oracleProperty, pass, violation } from '../oracle-config.js'
import { rowsForLoadSubset } from './pagination-fixtures.js'
import type { LoadSubsetOptions, SyncConfig } from '../../src/types.js'
import type { Observation } from '../oracle-config.js'

/**
 * An authoritative ordered repair holds the last public window through its
 * bounded retry. Rows written by the failed attempt cannot release that hold.
 * The reference removes the authored deletion and takes the next sorted page.
 * It has no request cache, retry latch, or graph state.
 */
const failureModes = ['throw', 'reject'] as const
type History = {
  failure: (typeof failureModes)[number]
  width: number
  firstId: number
}
type Row = { id: number; rank: number }
type Cut = {
  rows: Array<number>
  requests: number
  publications: Array<Array<number>>
}

const sourceRows = ({ firstId }: History): Array<Row> =>
  Array.from({ length: 12 }, (_, rank) => ({ id: firstId + rank, rank }))

function model(history: History) {
  const ordered = sourceRows(history).sort((a, b) => a.rank - b.rank)
  return {
    prior: ordered.slice(0, history.width).map(({ id }) => id),
    replacement: ordered.slice(1, 1 + history.width).map(({ id }) => id),
  }
}

function createRepairSource(
  history: History,
  options: { held?: Promise<void>; ties?: boolean; succeeds?: boolean } = {},
) {
  const truth = sourceRows(history).map((row) =>
    options.ties ? { ...row, rank: Math.floor(row.rank / 2) } : row,
  )
  const installed = new Set<number>()
  const failure = new Error('ordered repair failed after applying a row')
  const requests: Array<LoadSubsetOptions> = []
  let repairing = false
  let partialId: number | undefined
  let operations!: Parameters<SyncConfig<Row, number>['sync']>[0]
  const collection = createCollection<Row, number>({
    getKey: ({ id }) => id,
    autoIndex: 'eager',
    defaultIndexType: BTreeIndex,
    syncMode: 'on-demand',
    sync: {
      sync(sync) {
        operations = sync
        sync.markReady()
        return {
          loadSubset(request) {
            if (repairing) requests.push(request)
            const first = repairing && requests.length === 1
            const fail = first && !options.succeeds
            const selected = rowsForLoadSubset(truth, request).filter(
              ({ id }) => !installed.has(id),
            )
            const deliver = () => {
              if (request.signal?.aborted) return Promise.resolve()
              sync.begin()
              for (const value of fail ? selected.slice(0, 1) : selected) {
                if (fail) partialId = value.id
                installed.add(value.id)
                sync.write({ type: 'insert', value })
              }
              const applied = sync.commit()
              if (fail && history.failure === 'throw') throw failure
              return Promise.resolve(applied).then(() => {
                if (fail) throw failure
              })
            }
            return first && options.held
              ? options.held.then(deliver)
              : deliver()
          },
          unloadSubset() {},
        }
      },
    },
  })
  return {
    collection,
    requests,
    failure,
    partialApplied: () => partialId !== undefined && collection.has(partialId),
    removeFirst() {
      repairing = true
      const removed = truth.shift()!
      operations.begin()
      operations.write({ type: 'delete', value: removed })
      installed.delete(removed.id)
      return operations.commit()
    },
  }
}

async function drive(
  history: History,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const source = createRepairSource(history)
  const publications: Array<Array<number>> = []
  const live = createLiveQueryCollection((q) =>
    q
      .from({ row: source.collection })
      .orderBy(({ row }) => row.rank)
      .limit(history.width),
  )
  const read = () => live.toArray.map(({ id }) => id)
  const check = (checkpoint: string) =>
    observe(checkpoint, {
      rows: read(),
      requests: source.requests.length,
      publications: [...publications],
    } satisfies Cut)
  let unsubscribe: (() => void) | undefined
  try {
    await live.preload()
    check('preloaded')
    const subscriber = live.subscribeChanges(() => publications.push(read()))
    unsubscribe = () => subscriber.unsubscribe()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await source.removeFirst()
    await vi.advanceTimersByTimeAsync(0)
    if (
      source.partialApplied() &&
      live.utils.lastSubsetError === source.failure
    ) {
      observe('reach', history.failure)
    }
    check('failed repair applied only at source')
    await vi.advanceTimersByTimeAsync(249)
    check('before retry deadline')
    await vi.advanceTimersByTimeAsync(1)
    check('retry applied')
  } finally {
    unsubscribe?.()
    try {
      await live.cleanup()
      await source.collection.cleanup()
    } finally {
      vi.useRealTimers()
    }
  }
}

function compare(
  history: History,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof model>,
) {
  const law =
    'authoritative repair retains the previous complete window until the retry applies'
  const cuts = [
    ['preloaded', { rows: expected.prior, requests: 0, publications: [] }],
    [
      'failed repair applied only at source',
      { rows: expected.prior, requests: 1, publications: [] },
    ],
    [
      'before retry deadline',
      { rows: expected.prior, requests: 1, publications: [] },
    ],
    [
      'retry applied',
      {
        rows: expected.replacement,
        requests: 2,
        publications: [expected.replacement],
      },
    ],
  ] as const
  for (const [checkpoint, value] of cuts) {
    const actual = trace.find((event) => event.checkpoint === checkpoint)?.value
    if (JSON.stringify(actual) !== JSON.stringify(value)) {
      return violation(
        checkpoint,
        'repair request, rows or publication differs',
        law,
        { actual, expected: value },
      )
    }
  }
  return trace.some(
    ({ checkpoint, value }) =>
      checkpoint === 'reach' && value === history.failure,
  )
    ? pass
    : violation(
        'failed repair',
        'the failed attempt did not apply a partial row',
        law,
      )
}

oracleProperty({
  id: 'ordered-work.automatic-repair',
  law: {
    statement:
      'A partially applied failed repair keeps the settled public window until the scheduled retry applies its replacement.',
    authority:
      'Live-query ARCHITECTURE.md, Ordered requests, continuation, and recovery and Atomic window publication.',
    limits:
      'One indexed on-demand root, one deletion, and a successful first retry. The adapter can throw or reject after applying a row.',
  },
  owns: [
    'src/query/live/collection-config-builder.ts#CollectionConfigBuilder.trackOrderedLoadPromise',
  ],
  histories: {
    arbitrary: fc.record({
      failure: fc.constantFrom(...failureModes),
      width: fc.integer({ min: 2, max: 4 }),
      firstId: fc.integer({ min: 1, max: 100 }),
    }),
    runs: 10,
    fixedSeeds: [2326],
    states: failureModes,
    constructed: failureModes.map((failure) => ({
      name: failure,
      enters: [failure],
      build: (sample: History) => ({ ...sample, failure }),
    })),
  },
  resolve: (history) => history,
  model,
  driver: drive,
  check: compare,
})

// Each ordered branch keeps its own provider coverage. A peer's successful
// tie request cannot certify the branch whose repair failed. The union becomes
// publishable when both authored deletions have complete replacement pages.
oracleProperty({
  id: 'ordered-work.overlapping-repair',
  law: {
    statement:
      'A peer ordered continuation cannot publish a graph while another required repair still has a failed replacement.',
    authority:
      'Live-query ARCHITECTURE.md, Ordered requests, continuation, and recovery and Atomic window publication.',
    limits:
      'Two indexed ordered UNION ALL branches, a partially applied rejection on one, and a successful tie request on the other.',
  },
  owns: [
    'src/query/live/collection-config-builder.ts#CollectionConfigBuilder.trackOrderedLoadPromise',
  ],
  histories: {
    arbitrary: fc.record({
      firstId: fc.integer({ min: 1, max: 50 }),
      width: fc.integer({ min: 2, max: 4 }),
      failure: fc.constant('reject' as const),
    }),
    runs: 8,
    fixedSeeds: [2326],
    states: ['peer-tie-before-retry'],
    constructed: [
      {
        name: 'peer tie before retry',
        enters: ['peer-tie-before-retry'],
        build: (history: History) => history,
      },
    ],
  },
  resolve: (history) => history,
  model(history) {
    const leader = model(history)
    const peer = model({ ...history, firstId: history.firstId + 100 })
    return {
      prior: [...leader.prior, ...peer.prior],
      replacement: [...leader.replacement, ...peer.replacement],
    }
  },
  async driver(history, observe) {
    const first = createDeferred<void>()
    const second = createDeferred<void>()
    const failedSource = createRepairSource(history, { held: first.promise })
    const peerSource = createRepairSource(
      { ...history, firstId: history.firstId + 100 },
      { held: second.promise, ties: true, succeeds: true },
    )
    const live = createLiveQueryCollection((q) =>
      q.unionAll(
        q
          .from({ a: failedSource.collection })
          .orderBy(({ a }) => a.rank)
          .limit(history.width)
          .select(({ a }) => ({ id: a.id })),
        q
          .from({ b: peerSource.collection })
          .orderBy(({ b }) => b.rank)
          .orderBy(({ b }) => b.id)
          .limit(history.width)
          .select(({ b }) => ({ id: b.id })),
      ),
    )
    const read = () => live.toArray.map(({ id }) => id).sort((l, r) => l - r)
    const publications: Array<ReturnType<typeof read>> = []
    const cut = (checkpoint: string) =>
      observe(checkpoint, { rows: read(), publications: [...publications] })
    let unsubscribe: (() => void) | undefined
    try {
      await live.preload()
      const subscription = live.subscribeChanges(() =>
        publications.push(read()),
      )
      unsubscribe = () => subscription.unsubscribe()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await Promise.all([failedSource.removeFirst(), peerSource.removeFirst()])
      await vi.advanceTimersByTimeAsync(0)
      const twoHeld =
        failedSource.requests.length === 1 && peerSource.requests.length === 1
      cut('both repair prefixes held')
      first.resolve()
      await vi.advanceTimersByTimeAsync(0)
      const aFailed =
        failedSource.partialApplied() &&
        live.utils.lastSubsetError === failedSource.failure
      cut('first repair failed')
      second.resolve()
      await vi.advanceTimersByTimeAsync(0)
      const bAppliedTie =
        peerSource.requests
          .slice(1)
          .some(
            (request) =>
              request.where !== undefined && request.limit === undefined,
          ) && peerSource.collection.has(history.firstId + 100 + history.width)
      if (
        twoHeld &&
        aFailed &&
        bAppliedTie &&
        failedSource.requests.length === 1
      )
        observe('reach', 'peer-tie-before-retry')
      cut('peer tie applied')
      await vi.advanceTimersByTimeAsync(250)
      cut('first repair retried')
    } finally {
      unsubscribe?.()
      first.resolve()
      second.resolve()
      try {
        await live.cleanup()
        await failedSource.collection.cleanup()
        await peerSource.collection.cleanup()
      } finally {
        vi.useRealTimers()
      }
    }
  },
  check(_history, trace, expected) {
    const law = 'all required branches must complete before the union publishes'
    const cuts = [
      ['both repair prefixes held', { rows: expected.prior, publications: [] }],
      ['first repair failed', { rows: expected.prior, publications: [] }],
      ['peer tie applied', { rows: expected.prior, publications: [] }],
      [
        'first repair retried',
        { rows: expected.replacement, publications: [expected.replacement] },
      ],
    ] as const
    for (const [checkpoint, value] of cuts) {
      const actual = trace.find(
        (event) => event.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(value))
        return violation(
          checkpoint,
          'the ordered union exposed an incomplete branch repair',
          law,
          { actual, expected: value },
        )
    }
    return trace.some(
      (event) =>
        event.checkpoint === 'reach' && event.value === 'peer-tie-before-retry',
    )
      ? pass
      : violation(
          'peer tie applied',
          'the provider did not execute the overlapping repair schedule',
          law,
        )
  },
})

// A quiet, exhausted branch can require a full local prefix read even when
// its latch prevents a provider request. This oracle counts rows returned by
// that actual read and varies only the unchanged branch's resident population.
// The other branches start authentic bounded repair requests. The rejected
// request writes no rows and cannot create new work for the exhausted branch.
const failedRepairWorkStates = ['earlier failure', 'final failure'] as const
type FailedRepairWorkState = (typeof failedRepairWorkStates)[number]
type FailedRepairWorkHistory = {
  firstId: number
  rows: number
  growth: number
  settlement: FailedRepairWorkState
}
const failedRepairWorkLaw =
  'A write-free failed ordered repair keeps local snapshot work independent of the population of an exhausted sibling branch.'

function createPrefixWorkSource(
  rows: Array<Row>,
  indexed: boolean,
  held?: Promise<void>,
  failure?: Error,
) {
  const truth = [...rows]
  const requests: Array<LoadSubsetOptions> = []
  const installed = new Set<number>()
  let repair = false
  let heldRequest: LoadSubsetOptions | undefined
  let heldRequestAnswered = false
  let subscription: CollectionSubscription | undefined
  let sync!: Parameters<SyncConfig<Row, number>['sync']>[0]
  let appliedWrites = 0
  const collection = createCollection<Row, number>({
    getKey: ({ id }) => id,
    syncMode: 'on-demand',
    autoIndex: indexed ? 'eager' : 'off',
    defaultIndexType: indexed ? BTreeIndex : undefined,
    sync: {
      sync(operations) {
        sync = operations
        sync.markReady()
        return {
          loadSubset(options) {
            requests.push(options)
            if (options.subscription instanceof CollectionSubscription)
              subscription = options.subscription
            const deliver = () => {
              if (options.signal?.aborted) return true
              const selected = rowsForLoadSubset(truth, options).filter(
                ({ id }) => !installed.has(id),
              )
              if (selected.length === 0) return true
              sync.begin()
              for (const value of selected) {
                installed.add(value.id)
                appliedWrites++
                sync.write({ type: 'insert', value })
              }
              return sync.commit(options.signal)
            }
            if (repair && !heldRequest && held) {
              heldRequest = options
              return held.then(() => {
                heldRequestAnswered = true
                if (failure) throw failure
                const applied = deliver()
                return applied === true ? undefined : applied
              })
            }
            return deliver()
          },
        }
      },
    },
  })
  return {
    collection,
    requests,
    heldRequest: () => heldRequest,
    heldRequestAnswered: () => heldRequestAnswered,
    subscription: () => subscription,
    writes: () => appliedWrites,
    async invalidate() {
      repair = true
      const removed = truth.shift()!
      installed.delete(removed.id)
      sync.begin()
      sync.write({ type: 'delete', key: removed.id })
      await sync.commit()
    },
  }
}

async function observeFailedRepairWork(
  firstId: number,
  population: number,
  settlement: FailedRepairWorkState,
) {
  const failing = createDeferred<void>()
  const peer = createDeferred<void>()
  const failure = new Error('ordered repair rejects without a write')
  const rowsAt = (count: number, start: number) =>
    Array.from({ length: count }, (_, rank) => ({ id: start + rank, rank }))
  const short = createPrefixWorkSource(rowsAt(population, firstId), false)
  const failingSource = createPrefixWorkSource(
    rowsAt(2, firstId + 100),
    true,
    failing.promise,
    failure,
  )
  const peerSource = createPrefixWorkSource(
    rowsAt(2, firstId + 200),
    true,
    peer.promise,
  )
  const markers = createCollection(
    localOnlyCollectionOptions({
      getKey: ({ id }: { id: number }) => id,
      initialData: [] as Array<{ id: number }>,
    }),
  )
  const view = createLiveQueryCollection((q) =>
    q.unionAll(
      q
        .from({ root: short.collection })
        .leftJoin({ marker: markers }, ({ root, marker }) =>
          eq(root.id, marker.id),
        )
        .where(({ marker }) => not(isUndefined(marker.id)))
        .orderBy(({ root }) => root.rank)
        .limit(2)
        .select(({ root }) => ({ id: root.id })),
      q
        .from({ a: failingSource.collection })
        .orderBy(({ a }) => a.rank)
        .limit(2)
        .select(({ a }) => ({ id: a.id })),
      q
        .from({ b: peerSource.collection })
        .orderBy(({ b }) => b.rank)
        .limit(2)
        .select(({ b }) => ({ id: b.id })),
    ),
  )
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await view.preload()
    await vi.advanceTimersByTimeAsync(0)
    const subscription = short.subscription()
    if (!subscription) return
    const read = subscription.readOrderedSnapshot.bind(subscription)
    let rowsRead = 0
    const recorder = vi
      .spyOn(subscription, 'readOrderedSnapshot')
      .mockImplementation((options) => {
        const result = read(options)
        rowsRead += result.length
        return result
      })
    try {
      await Promise.all([failingSource.invalidate(), peerSource.invalidate()])
      await vi.advanceTimersByTimeAsync(0)
      const bothHeld = [failingSource, peerSource].every(
        (source) =>
          source.heldRequest()?.signal?.aborted === false &&
          !source.heldRequestAnswered(),
      )
      if (settlement === 'final failure') {
        peer.resolve()
        await vi.advanceTimersByTimeAsync(0)
      }
      const peerAnswered = peerSource.heldRequestAnswered()
      const writes = failingSource.writes()
      const providerRequests = short.requests.length
      const resident = short.collection.size
      rowsRead = 0
      failing.resolve()
      await vi.advanceTimersByTimeAsync(0)
      return {
        premise: {
          resident,
          bothHeld,
          peerAnswered,
          writesAfter: failingSource.writes() - writes,
          requestsAfter: short.requests.length - providerRequests,
          ownError: view.utils.lastSubsetError === failure,
          publicRows: view.toArray.map(({ id }) => id),
        },
        rowsRead,
      }
    } finally {
      recorder.mockRestore()
    }
  } finally {
    failing.resolve()
    peer.resolve()
    try {
      await view.cleanup()
      for (const { collection } of [short, failingSource, peerSource])
        await collection.cleanup()
      await markers.cleanup()
    } finally {
      vi.useRealTimers()
    }
  }
}

oracleProperty({
  id: 'ordered-work.failed-repair-sibling-work',
  law: {
    statement: failedRepairWorkLaw,
    authority:
      'Live-query ARCHITECTURE.md, Ordered requests, continuation, and recovery and Physical planning and work.',
    limits:
      'Three UNION ALL branches. An unindexed on-demand LEFT-joined filter has an exhausted empty window, while two indexed siblings repair. The rejected repair writes no rows. The comparison precedes automatic retry and counts rows returned by the short source’s local ordered snapshot, with varied resident populations.',
  },
  owns: [
    'src/query/live/collection-config-builder.ts#CollectionConfigBuilder.trackOrderedLoadPromise',
  ],
  histories: {
    arbitrary: fc.record({
      firstId: fc.integer({ min: 1, max: 50 }),
      rows: fc.integer({ min: 3, max: 8 }),
      growth: fc.integer({ min: 2, max: 8 }),
      settlement: fc.constantFrom(...failedRepairWorkStates),
    }),
    runs: 10,
    fixedSeeds: [2326],
    states: failedRepairWorkStates,
    constructed: failedRepairWorkStates.map((settlement) => ({
      name: settlement,
      enters: [settlement],
      build: (sample: FailedRepairWorkHistory) => ({ ...sample, settlement }),
    })),
  },
  resolve: (history) => history,
  model({ firstId, rows, growth, settlement }) {
    return [rows, rows + growth].map((resident) => ({
      resident,
      bothHeld: true,
      peerAnswered: settlement === 'final failure',
      writesAfter: 0,
      requestsAfter: 0,
      ownError: true,
      publicRows: [100, 101, 200, 201].map((offset) => firstId + offset),
    }))
  },
  async driver({ firstId, rows, growth, settlement }, observe) {
    const small = await observeFailedRepairWork(firstId, rows, settlement)
    const large = await observeFailedRepairWork(
      firstId,
      rows + growth,
      settlement,
    )
    observe('receipts', [small?.premise, large?.premise])
    observe('local rows', [small?.rowsRead, large?.rowsRead])
    if (small && large) observe('reach', settlement)
  },
  check({ settlement }, trace, expected) {
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === 'receipts',
    )?.value
    if (JSON.stringify(actual) !== JSON.stringify(expected))
      return violation(
        'receipts',
        'The production driver did not reach two held repairs and the write-free rejection cut.',
        failedRepairWorkLaw,
        { actual, expected },
      )
    const work = trace.find(
      ({ checkpoint }) => checkpoint === 'local rows',
    )?.value
    if (
      !Array.isArray(work) ||
      work.length !== 2 ||
      typeof work[0] !== 'number' ||
      typeof work[1] !== 'number' ||
      work[1] > work[0]
    )
      return violation(
        'local rows',
        'The failed repair read more rows when the exhausted sibling source grew.',
        failedRepairWorkLaw,
        {
          actual: work,
          expected: 'larger population reads no additional rows',
        },
      )
    if (
      !trace.some(
        ({ checkpoint, value }) =>
          checkpoint === 'reach' && value === settlement,
      )
    )
      return violation(
        'reach',
        'The repair cut was not observed.',
        failedRepairWorkLaw,
      )
    return pass
  },
  calibrations: failedRepairWorkStates.map((state) => ({
    name: `rejects missing ${state} reach`,
    history: { constructed: state },
    law: failedRepairWorkLaw,
    corrupt: (trace) =>
      trace.filter(({ checkpoint }) => checkpoint !== 'reach'),
  })),
})
