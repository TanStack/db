import { setImmediate as flush } from 'node:timers/promises'
import fc from 'fast-check'
import * as db from '../../src/index.js'
import { createDeferred } from '../../src/deferred.js'
import { oracleProperty, pass, violation } from '../oracle-config.js'
import { evaluateReferenceExpression } from '../reference-expression-oracle.js'
import { rowsForLoadSubset } from './pagination-fixtures.js'
import { registerPreloadWithHeldWindow } from './ordered-include-admission-oracle.js'
import { controlledIncludeProvider } from './ordered-include-publication-oracle.js'
import { registerOrderedWindowIncludeRetry } from './ordered-window-include-retry-oracle.js'
import type { Observation } from '../oracle-config.js'
import type { InitialQueryBuilder } from '../../src/query/builder/index.js'
import type { SyncConfig } from '../../src/types.js'

registerPreloadWithHeldWindow({
  id: 'replay.preload-held-window',
  owns: [
    'src/query/live/collection-config-builder.ts#CollectionConfigBuilder.setWindow',
  ],
  db,
  provider: controlledIncludeProvider(db),
})

registerOrderedWindowIncludeRetry({
  id: 'replay.retry-after-include-input',
  owns: [
    'src/query/live/collection-config-builder.ts#CollectionConfigBuilder.maybeRunGraph',
    'src/query/live/subset-demand-controller.ts#startSegment',
  ],
  db,
  provider: controlledIncludeProvider(db),
  canLoadSynchronously: true,
  canTruncate: true,
})

/** A later ordinary joined-source write cannot release a failed window.
 * The independent model keeps the settled one-row result until another
 * window operation establishes coverage for the requested bounds. */
type JoinedWindowHistory = { first: number; descending: boolean }
const failedJoinState = 'ordinary marker applied after a failed joined window'
const failedJoinLaw =
  'A failed joined-filter move retains the settled window through an ordinary source write.'

oracleProperty({
  id: 'replay.joined-window-failure-retention',
  owns: [
    'src/query/live/collection-config-builder.ts#CollectionConfigBuilder.setWindow',
  ],
  law: {
    statement: failedJoinLaw,
    authority:
      'Live-query ARCHITECTURE.md, Atomic window publication and Coherent publication.',
    limits:
      'An eager ordered root and one positive LEFT-join filter. A two-row move fails on keyed joined demand before an ordinary marker write applies.',
  },
  histories: {
    arbitrary: fc.record({
      first: fc.integer({ min: 1, max: 100 }),
      descending: fc.boolean(),
    }),
    runs: 12,
    fixedSeeds: [2326],
    states: [failedJoinState],
    constructed: [false, true].map((descending) => ({
      name: descending ? 'descending joined filter' : 'ascending joined filter',
      enters: [failedJoinState],
      build: (sample: JoinedWindowHistory) => ({ ...sample, descending }),
    })),
  },
  resolve: (history) => history,
  model: ({ first }) => ({
    receipt: 'own-error',
    window: { offset: 0, limit: 1 },
    rows: [first],
    leaked: false,
  }),
  async driver({ first, descending }, observe) {
    const second = first + 1
    const root = db.createCollection(
      db.localOnlyCollectionOptions({
        getKey: ({ id }) => id,
        initialData: [{ id: first, rank: 1 }],
      }),
    )
    const markerRows = [first, second].map((parentId) => ({
      id: 10 * parentId,
      parentId,
    }))
    type Marker = (typeof markerRows)[number]
    const pending = createDeferred<void>()
    const fault = new Error('the joined acquisition failed')
    const requests: Array<{ keys: Array<number>; signal?: AbortSignal }> = []
    let operations!: Parameters<SyncConfig<Marker, number>['sync']>[0]
    const markers = db.createCollection<Marker, number>({
      getKey: (row) => row.id,
      autoIndex: 'eager',
      defaultIndexType: db.BTreeIndex,
      syncMode: 'on-demand',
      sync: {
        sync(sync) {
          operations = sync
          sync.markReady()
          return {
            loadSubset({ where, signal }) {
              const rows = markerRows.filter(
                (row) =>
                  !where || evaluateReferenceExpression(where, row) === true,
              )
              requests.push({
                keys: rows.map(({ parentId }) => parentId),
                signal,
              })
              if (rows.some(({ parentId }) => parentId === second))
                return pending.promise
              if (!rows.length || markers.has(10 * first)) return true
              sync.begin()
              sync.write({ type: 'insert', value: markerRows[0]! })
              return sync.commit()
            },
          }
        },
      },
    })
    const live = db.createLiveQueryCollection((q) =>
      q
        .from({ parent: root })
        .leftJoin({ marker: markers }, ({ parent, marker }) =>
          db.eq(parent.id, marker.parentId),
        )
        .where(({ marker }) => db.not(db.isUndefined(marker.id)))
        .orderBy(({ parent }) => parent.rank, descending ? 'desc' : 'asc')
        .limit(1)
        .select(({ parent }) => ({ id: parent.id, rank: parent.rank })),
    )
    const read = () => live.toArray.map(({ id }) => id)
    const snapshots: Array<Array<number>> = []
    let stop: (() => void) | undefined
    try {
      await live.preload()
      observe('preload', read())
      const subscription = live.subscribeChanges(() => snapshots.push(read()), {
        includeInitialState: false,
      })
      stop = () => subscription.unsubscribe()
      root.insert({ id: second, rank: 2 })
      await flush()
      const held = requests.find(
        ({ keys }) => keys.length === 1 && keys[0] === second,
      )
      const move = Promise.resolve(live.utils.setWindow({ limit: 2 })).then(
        () => 'fulfilled',
        (error: unknown) => (error === fault ? 'own-error' : 'other-error'),
      )
      const activeAtMove =
        held?.signal?.aborted === false && !markers.has(10 * second)
      pending.reject(fault)
      const receipt = await Promise.race([move, flush().then(() => 'pending')])
      const publication = () => ({
        receipt,
        window: live.utils.getWindow(),
        rows: read(),
        leaked: snapshots.some(
          (rows) => rows.length !== 1 || rows[0] !== first,
        ),
      })
      observe('rejection', publication())
      operations.begin()
      operations.write({ type: 'insert', value: markerRows[1]! })
      await operations.commit()
      await flush()
      if (activeAtMove && markers.has(10 * second))
        observe('reach', failedJoinState)
      observe('ordinary marker applied', publication())
    } finally {
      pending.resolve()
      stop?.()
      await live.cleanup()
      await markers.cleanup()
      await root.cleanup()
    }
  },
  check(_history, trace, expected) {
    if (
      !trace.some(
        (event) =>
          event.checkpoint === 'reach' && event.value === failedJoinState,
      )
    )
      return violation(
        'source write premise',
        'The held joined demand and applied marker are required.',
        failedJoinLaw,
      )
    for (const [checkpoint, value] of [
      ['preload', expected.rows],
      ['rejection', expected],
      ['ordinary marker applied', expected],
    ] as const) {
      const actual = trace.find(
        (event) => event.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(value))
        return violation(
          checkpoint,
          'The failed move exposed a different window.',
          failedJoinLaw,
          { actual, expected: value },
        )
    }
    return pass
  },
  calibrations: [
    {
      name: 'rejects a missing held joined demand',
      law: failedJoinLaw,
      history: { constructed: 'ascending joined filter' },
      corrupt: (trace) => trace.filter((event) => event.checkpoint !== 'reach'),
    },
  ],
})

/**
 * A ready query can need a refill after its visible marker is deleted. The
 * joined adapter's receipt settles before the aggregate keyed demand. At
 * that cut, the root has not yet acquired the replacement row. Successful
 * empty settlement and rejection both release the refill. Only rejection
 * reports a request error.
 */
type JoinedRefillFailureHistory = {
  first: number
  gap: number
  descending: boolean
  rejected: boolean
}
const joinedRefillFailureState = (rejected: boolean) =>
  rejected ? 'held joined request rejects' : 'held joined request applies empty'
const joinedRefillFailureLaw =
  'Ordered refill waits for joined demand to settle. A ready query reports a rejected demand and converges over available matching rows.'

oracleProperty({
  id: 'replay.refill-after-joined-request-failure',
  law: {
    statement: joinedRefillFailureLaw,
    authority:
      'Live-query ARCHITECTURE.md, ordered requests and continuation and law 16, which keeps an ordinary failed request from holding publication in a ready query.',
    limits:
      'One finite on-demand indexed root and a positive LEFT-joined existence filter. A marker deletion after readiness needs a refill through an intervening root whose keyed request resolves empty or rejects. No imperative move or source replay.',
  },
  owns: [
    'src/query/live/collection-config-builder.ts#CollectionConfigBuilder.beginDemand',
    'src/query/live/collection-config-builder.ts#CollectionConfigBuilder.failDemand',
  ],
  histories: {
    arbitrary: fc.record({
      first: fc.integer({ min: 1, max: 100 }),
      gap: fc.integer({ min: 1, max: 6 }),
      descending: fc.boolean(),
      rejected: fc.boolean(),
    }),
    runs: 8,
    fixedSeeds: [2326],
    states: [false, true].map(joinedRefillFailureState),
    constructed: [false, true].map((rejected) => ({
      name: joinedRefillFailureState(rejected),
      enters: [joinedRefillFailureState(rejected)],
      build: (sample: JoinedRefillFailureHistory) => ({ ...sample, rejected }),
    })),
  },
  resolve: (history) => history,
  model({ first, gap, rejected }) {
    return {
      initial: [first],
      'transport ready': { status: 'ready', rootReceivedReplacement: false },
      after: {
        status: 'ready',
        error: rejected,
        rows: [first + 2 * gap],
        installed: true,
      },
    }
  },
  async driver({ first, gap, descending, rejected }, observe) {
    const blocked = first + gap
    const replacement = first + 2 * gap
    const rootRows = [first, blocked, replacement].map((id, rank) => ({
      id,
      rank: descending ? -rank : rank,
    }))
    type Root = (typeof rootRows)[number]
    const installedRoot = new Set<number>()
    const root = db.createCollection<Root, number>({
      getKey: ({ id }) => id,
      syncMode: 'on-demand',
      autoIndex: 'eager',
      defaultIndexType: db.BTreeIndex,
      sync: {
        sync({ begin, write, commit, markReady }) {
          markReady()
          return {
            loadSubset(options) {
              begin()
              for (const value of rowsForLoadSubset(rootRows, options)) {
                if (installedRoot.has(value.id)) continue
                installedRoot.add(value.id)
                write({ type: 'insert', value })
              }
              return commit(options.signal)
            },
          }
        },
      },
    })
    type Marker = { id: number }
    const available = new Set([first, replacement])
    const fault = new Error('the intervening marker request failed')
    const gate = createDeferred<void>()
    let held: AbortSignal | undefined
    let transportReady:
      { status: string; rootReceivedReplacement: boolean } | undefined
    let markerSync!: Parameters<SyncConfig<Marker, number>['sync']>[0]
    const markers = db.createCollection<Marker, number>({
      getKey: ({ id }) => id,
      syncMode: 'on-demand',
      autoIndex: 'eager',
      defaultIndexType: db.BTreeIndex,
      sync: {
        sync(operations) {
          markerSync = operations
          const { begin, write, commit, markReady } = operations
          markReady()
          return {
            loadSubset({ where, signal, subscription }) {
              const matches = (id: number) =>
                !where || evaluateReferenceExpression(where, { id }) === true
              if (!held && where && matches(blocked)) {
                held = signal
                if (subscription) {
                  const receiptFinished = () =>
                    queueMicrotask(() => {
                      // Observe the adapter's receipt and root acquisitions
                      // before the keyed demand's settlement callback.
                      transportReady = {
                        status: subscription.status,
                        rootReceivedReplacement: installedRoot.has(replacement),
                      }
                    })
                  void gate.promise.then(receiptFinished, receiptFinished)
                }
                return gate.promise
              }
              begin()
              for (const id of available) {
                if (matches(id) && !markers.has(id))
                  write({ type: 'insert', value: { id } })
              }
              return commit(signal)
            },
          }
        },
      },
    })
    const live = db.createLiveQueryCollection((q) =>
      q
        .from({ parent: root })
        .leftJoin({ marker: markers }, ({ parent, marker }) =>
          db.eq(parent.id, marker.id),
        )
        .where(({ marker }) => db.not(db.isUndefined(marker.id)))
        .orderBy(({ parent }) => parent.rank, descending ? 'desc' : 'asc')
        .limit(1)
        .select(({ parent }) => ({ id: parent.id })),
    )
    const read = () => live.toArray.map(({ id }) => id)
    try {
      await live.preload()
      observe('initial', read())
      available.delete(first)
      markerSync.begin()
      markerSync.write({ type: 'delete', key: first })
      await markerSync.commit()
      await flush()
      const inFlight =
        held?.aborted === false && root.has(blocked) && !root.has(replacement)
      if (rejected) gate.reject(fault)
      else gate.resolve()
      await flush()
      if (inFlight) observe('reach', joinedRefillFailureState(rejected))
      observe('transport ready', transportReady)
      observe('after', {
        status: live.status,
        error: live.utils.lastSubsetError === fault,
        rows: read(),
        installed: root.has(replacement),
      })
    } finally {
      gate.resolve()
      await live.cleanup()
      await markers.cleanup()
      await root.cleanup()
    }
  },
  check({ rejected }, trace, expected) {
    if (
      !trace.some(
        ({ checkpoint, value }) =>
          checkpoint === 'reach' &&
          value === joinedRefillFailureState(rejected),
      )
    )
      return violation(
        'joined refill reach',
        'The driver did not hold an intervening joined request.',
        joinedRefillFailureLaw,
      )
    for (const [checkpoint, prediction] of Object.entries(expected)) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(prediction))
        return violation(
          checkpoint,
          checkpoint === 'transport ready'
            ? 'The root advanced before the joined demand settled.'
            : 'The ready query did not converge over the available rows.',
          joinedRefillFailureLaw,
          { actual, expected: prediction },
        )
    }
    return pass
  },
  calibrations: [
    {
      name: 'rejects missing joined refill reach',
      law: joinedRefillFailureLaw,
      history: { constructed: joinedRefillFailureState(true) },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== 'reach'),
    },
  ],
})

/**
 * Keyed work may establish an initial ordered result after its broad
 * acquisition fails, even when the ordered source is wrapped in an
 * unwindowed query. After readiness, a same-bounds move has its own verdict.
 * A partial source write cannot release that failed move's publication.
 */
const orderedSourceShapes = [
  'keyed preload in an unwindowed outer query',
  'established move fails after a partial source write',
] as const
type OrderedSourceShape = (typeof orderedSourceShapes)[number]
const orderedSourceFailureLaw =
  'Keyed coverage can establish preload. A later rejected ordered move keeps its prior publication.'

oracleProperty({
  id: 'replay.ordered-source-failure-authority',
  law: {
    statement: orderedSourceFailureLaw,
    authority:
      'Live-query ARCHITECTURE.md, Initial readiness and Atomic window publication.',
    limits:
      'A controlled indexed root and one inner join. A broad initial acquisition fails after keyed data applies. The direct form also rejects a same-bounds move.',
  },
  owns: [
    'src/query/live/collection-config-builder.ts#CollectionConfigBuilder.trackOrderedLoadPromise',
  ],
  histories: {
    arbitrary: fc.record({
      shape: fc.constantFrom(...orderedSourceShapes),
      id: fc.integer({ min: 1, max: 100 }),
      descending: fc.boolean(),
      value: fc.integer({ min: -10, max: 10 }),
    }),
    runs: 10,
    fixedSeeds: [2326],
    states: orderedSourceShapes,
    constructed: orderedSourceShapes.map((shape) => ({
      name: shape,
      enters: [shape],
      build: (history: {
        shape: OrderedSourceShape
        id: number
        descending: boolean
        value: number
      }) => ({ ...history, shape }),
    })),
  },
  resolve: (history) => history,
  model({ shape, id, value }) {
    const wrapped = shape === orderedSourceShapes[0]
    const rows = [{ id, rank: id, value }]
    return {
      preload: {
        outcome: 'fulfilled',
        window: wrapped ? undefined : { offset: 0, limit: 1 },
        rows,
      },
      move: wrapped
        ? null
        : {
            outcome: 'own-error',
            window: { offset: 0, limit: 1 },
            rows,
            snapshots: [],
          },
    }
  },
  async driver({ shape, id, descending, value }, observe) {
    const wrapped = shape === orderedSourceShapes[0]
    const initial = { id, rank: id, value }
    const partial = { ...initial, value: value + 1 }
    const firstBroad = createDeferred<void>()
    const lastBroad = createDeferred<void>()
    const marker = createDeferred<void>()
    const firstFailure = new Error('initial broad acquisition failed')
    const lastFailure = new Error('ordered move acquisition failed')
    const requests: Array<{ broad: boolean; keys: Array<number> }> = []
    let broadCount = 0
    const root = db.createCollection<typeof initial, number>({
      getKey: (row) => row.id,
      autoIndex: 'eager',
      defaultIndexType: db.BTreeIndex,
      syncMode: 'on-demand',
      sync: {
        sync(operations) {
          operations.markReady()
          const apply = async (row: typeof initial) => {
            operations.begin()
            operations.write({
              type: root.has(row.id) ? 'update' : 'insert',
              value: row,
            })
            await operations.commit()
          }
          return {
            async loadSubset({ where, signal }) {
              const keys =
                !where || evaluateReferenceExpression(where, initial) === true
                  ? [id]
                  : []
              requests.push({ broad: where === undefined, keys })
              if (where) {
                if (!signal?.aborted && keys.length) await apply(initial)
                return
              }
              if (++broadCount === 1) {
                await firstBroad.promise
                if (!signal?.aborted) throw firstFailure
                return
              }
              await lastBroad.promise
              if (signal?.aborted) return
              await apply(partial)
              throw lastFailure
            },
          }
        },
      },
    })
    const markers = db.createCollection<
      { id: number; parentId: number },
      number
    >({
      getKey: (row) => row.id,
      autoIndex: 'eager',
      defaultIndexType: db.BTreeIndex,
      syncMode: 'on-demand',
      sync: {
        sync(operations) {
          operations.markReady()
          return {
            async loadSubset({ signal }) {
              await marker.promise
              if (signal?.aborted) return
              operations.begin()
              operations.write({
                type: markers.has(id) ? 'update' : 'insert',
                value: { id, parentId: id },
              })
              await operations.commit()
            },
          }
        },
      },
    })
    const expression = (q: InitialQueryBuilder) =>
      q
        .from({ parent: root })
        .innerJoin({ marker: markers }, ({ parent, marker: joined }) =>
          db.eq(parent.id, joined.parentId),
        )
        .orderBy(({ parent }) => parent.rank, descending ? 'desc' : 'asc')
        .limit(1)
        .select(({ parent }) => ({
          id: parent.id,
          rank: parent.rank,
          value: parent.value,
        }))
    const live = wrapped
      ? db.createLiveQueryCollection((q) =>
          q.from({ inner: expression(new db.Query()) }).select(({ inner }) => ({
            id: inner.id,
            rank: inner.rank,
            value: inner.value,
          })),
        )
      : db.createLiveQueryCollection(expression)
    const read = () =>
      live.toArray.map((row) => ({
        id: row.id,
        rank: row.rank,
        value: row.value,
      }))
    const snapshots: Array<ReturnType<typeof read>> = []
    let stop: (() => void) | undefined
    try {
      const preload = { outcome: 'pending' }
      void live.preload().then(
        () => (preload.outcome = 'fulfilled'),
        () => (preload.outcome = 'rejected'),
      )
      await flush()
      const broadStartedFirst = requests[0]?.broad === true
      marker.resolve()
      await flush()
      const keyedWhileHeld =
        requests.some(
          ({ broad, keys }) => !broad && keys.join() === String(id),
        ) &&
        root.get(id)?.value === initial.value &&
        preload.outcome === 'pending'
      firstBroad.resolve()
      await flush()
      observe('preload', {
        outcome: preload.outcome,
        window: live.utils.getWindow(),
        rows: read(),
      })
      if (wrapped) {
        if (broadStartedFirst && keyedWhileHeld) observe('reach', shape)
        observe('move', null)
        return
      }
      const subscription = live.subscribeChanges(() => snapshots.push(read()), {
        includeInitialState: false,
      })
      stop = () => subscription.unsubscribe()
      const move = { outcome: 'pending' }
      void Promise.resolve(live.utils.setWindow({ limit: 1 })).then(
        () => (move.outcome = 'fulfilled'),
        (error: unknown) =>
          (move.outcome = error === lastFailure ? 'own-error' : 'other-error'),
      )
      await flush()
      const retryHeld = broadCount === 2 && move.outcome === 'pending'
      lastBroad.resolve()
      await flush()
      if (
        broadStartedFirst &&
        keyedWhileHeld &&
        retryHeld &&
        root.get(id)?.value === partial.value
      )
        observe('reach', shape)
      observe('move', {
        outcome: move.outcome,
        window: live.utils.getWindow(),
        rows: read(),
        snapshots,
      })
    } finally {
      firstBroad.resolve()
      lastBroad.resolve()
      marker.resolve()
      stop?.()
      await live.cleanup()
      await markers.cleanup()
      await root.cleanup()
    }
  },
  check({ shape }, trace, expected) {
    for (const checkpoint of ['preload', 'move'] as const) {
      const actual = trace.find(
        (event) => event.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(expected[checkpoint]))
        return violation(
          checkpoint,
          'The ordered source decided a different publication.',
          orderedSourceFailureLaw,
          {
            actual,
            expected: expected[checkpoint],
          },
        )
    }
    return trace.some(
      (event) => event.checkpoint === 'reach' && event.value === shape,
    )
      ? pass
      : violation(
          'source acquisition premise',
          'The required source acquisitions did not apply in order.',
          orderedSourceFailureLaw,
        )
  },
  calibrations: orderedSourceShapes.map((shape) => ({
    name: `rejects missing ${shape}`,
    law: orderedSourceFailureLaw,
    history: { constructed: shape },
    corrupt: (trace) =>
      trace.filter(({ checkpoint }) => checkpoint !== 'reach'),
  })),
})

/**
 * A synchronous root loader can deliver input that changes current include
 * demand. An obsolete route cannot acquire coverage on behalf of a new
 * window. The independent model restores the first parent's correlation and
 * evaluates the widened window over the updated relation.
 */
type History = {
  first: number
  size: number
  width: number
  descending: boolean
}
type Parent = { id: number; rank: number; childKey: number }
const sourceRows = ({ first, size, descending }: History): Array<Parent> =>
  Array.from({ length: size }, (_, index) => ({
    id: first + index,
    rank: descending ? -index : index,
    childKey: first + index,
  }))

oracleProperty({
  id: 'replay.retry-after-loader-input',
  law: {
    statement:
      'Window retries follow routes after the ordered root loader’s synchronous input applies to the graph.',
    authority:
      'Live-query ARCHITECTURE.md, Atomic window publication, demand grouping, and stale demand law 6.',
    limits:
      'One indexed on-demand root and one controlled lazy include. The root restores the old visible key during a widening move.',
  },
  owns: [
    'src/query/live/collection-config-builder.ts#CollectionConfigBuilder.maybeRunGraph',
  ],
  histories: {
    arbitrary: fc.record({
      first: fc.integer({ min: 1, max: 100 }),
      size: fc.integer({ min: 4, max: 6 }),
      width: fc.integer({ min: 2, max: 3 }),
      descending: fc.boolean(),
    }),
    runs: 10,
    fixedSeeds: [2326],
    states: ['loader-supersedes-failed-route'],
    constructed: [
      {
        name: 'loader supersedes failed route',
        enters: ['loader-supersedes-failed-route'],
        build: (history: History) => history,
      },
    ],
  },
  resolve: (history) => history,
  model(history) {
    const sign = history.descending ? -1 : 1
    const ordered = sourceRows(history).sort((a, b) => sign * (a.rank - b.rank))
    return {
      initial: [{ id: ordered[0]!.id, children: [10 * ordered[0]!.childKey] }],
      retained: [{ id: ordered[0]!.id, children: [] }],
      moved: ordered
        .slice(0, history.width)
        .map((row) => ({ id: row.id, children: [10 * row.childKey] })),
    }
  },
  async driver(history, observe) {
    const parents = sourceRows(history)
    const children = parents.map(({ id }) => ({
      id: 10 * id,
      parentId: id,
      value: id,
    }))
    const outside = parents.at(-1)!.id
    const original = parents[0]!.childKey
    const installed = new Set<number>()
    const failure = new Error('progressive include load failed')
    const initial = createDeferred<void>()
    const obsolete = createDeferred<void>()
    const moved = createDeferred<void>()
    let response = initial
    let restoreOnLoad = false
    const restoration = { applied: false }
    let sync!: Parameters<SyncConfig<Parent, number>['sync']>[0]
    const correlateFirst = (childKey: number) => {
      const previousValue = parents[0]!
      const value = { ...previousValue, childKey }
      parents[0] = value
      sync.write({ type: 'update', value, previousValue })
    }
    const root = db.createCollection<Parent, number>({
      getKey: ({ id }) => id,
      autoIndex: 'eager',
      defaultIndexType: db.BTreeIndex,
      syncMode: 'on-demand',
      sync: {
        sync(operations) {
          sync = operations
          operations.markReady()
          return {
            loadSubset(options) {
              const rows = rowsForLoadSubset(parents, options).filter(
                ({ id }) => !installed.has(id),
              )
              operations.begin()
              if (restoreOnLoad) {
                restoreOnLoad = false
                restoration.applied = true
                correlateFirst(original)
              }
              for (const value of rows) {
                installed.add(value.id)
                operations.write({ type: 'insert', value })
              }
              return operations.commit()
            },
          }
        },
      },
    })
    const calls: Array<{ response: typeof response; keys: Array<number> }> = []
    const provider = controlledIncludeProvider(db)(async ({ where }) => {
      const rows = children.filter(
        (row) => !where || evaluateReferenceExpression(where, row) === true,
      )
      const current = response
      calls.push({
        response: current,
        keys: rows.map(({ parentId }) => parentId),
      })
      await current.promise
      return rows
    })
    const live = db.createLiveQueryCollection((q) =>
      q
        .from({ parent: root })
        .orderBy(
          ({ parent }) => parent.rank,
          history.descending ? 'desc' : 'asc',
        )
        .limit(1)
        .select(({ parent }) => ({
          id: parent.id,
          children: db.toArray(
            q
              .from({ child: provider.collection })
              .where(({ child }) => db.eq(child.parentId, parent.childKey))
              .select(({ child }) => ({ id: child.id })),
          ),
        })),
    )
    const read = () =>
      live.toArray.map(({ id, children: rows }) => ({
        id,
        children: rows.map(({ id: child }) => child),
      }))
    try {
      initial.resolve()
      await live.preload()
      observe('initial preload', read())
      response = obsolete
      sync.begin()
      correlateFirst(outside)
      await sync.commit()
      await flush()
      const requestedObsolete = calls.some(
        ({ response: held, keys }) =>
          held === obsolete && keys.includes(outside),
      )
      obsolete.reject(failure)
      await flush()
      const fault = live.health.error?.errors.some(
        ({ cause }) => cause === failure,
      )
      observe('progressive request failed', read())
      response = moved
      restoreOnLoad = true
      const receipt = { result: 'pending' }
      const move = Promise.resolve(
        live.utils.setWindow({ limit: history.width }),
      ).then(
        () => {
          receipt.result = 'fulfilled'
        },
        () => {
          receipt.result = 'rejected'
        },
      )
      await flush()
      if (
        requestedObsolete &&
        fault &&
        restoration.applied &&
        root.get(original)?.childKey === original
      )
        observe('reach', 'loader-supersedes-failed-route')
      observe('during ordered continuation', {
        rows: read(),
        receipt: receipt.result,
      })
      observe(
        'reacquired obsolete route',
        calls.some(
          ({ response: held, keys }) =>
            held === moved && keys.includes(outside),
        ),
      )
      moved.resolve()
      await move
      observe('move completed', { rows: read(), receipt: receipt.result })
    } finally {
      initial.resolve()
      obsolete.resolve()
      moved.resolve()
      await live.cleanup()
      await provider.cleanup()
      await root.cleanup()
    }
  },
  check(_history, trace, expected) {
    const law = 'retry only routes that survive synchronous loader input'
    const cuts = [
      ['initial preload', expected.initial],
      ['progressive request failed', expected.retained],
      [
        'during ordered continuation',
        { rows: expected.retained, receipt: 'pending' },
      ],
      ['reacquired obsolete route', false],
      ['move completed', { rows: expected.moved, receipt: 'fulfilled' }],
    ] as const
    for (const [checkpoint, value] of cuts) {
      const actual = trace.find(
        (event) => event.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(value)) {
        return violation(
          checkpoint,
          'the applied root input and requested move disagree',
          law,
          { actual, expected: value },
        )
      }
    }
    return trace.some(
      (event) =>
        event.checkpoint === 'reach' &&
        event.value === 'loader-supersedes-failed-route',
    )
      ? pass
      : violation(
          'during ordered continuation',
          'the ordered loader did not retire the failed route',
          law,
        )
  },
})
