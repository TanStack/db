import fc from 'fast-check'
import { createCollection } from '../../src/collection/index.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { eq, isUndefined } from '../../src/query/builder/functions.js'
import { createLiveQueryCollection } from '../../src/query/live-query-collection.js'
import { OrderedSourceLoader } from '../../src/query/live/ordered-source-loader.js'
import { evaluateReferenceExpression } from '../reference-expression-oracle.js'
import {
  createDeferred,
  createOrderByInfo,
} from './ordered-source-loader-support.js'
import type { LoadSubsetOptions, SyncConfig } from '../../src/types.js'
import type { Observation, Verdict } from '../oracle-property.js'

/**
 * Cursor reset gives truncate replay authority over every pre-truncate
 * ordered request, including one whose adapter returns true after performing
 * the truncate itself. Its old result starts no tie. The replacement replays
 * that page and reads the full source, then publishes its first ordered row.
 * Without replacement the same provider completes a page and its tie before
 * preload returns. See ARCHITECTURE.md, Ordered requests, continuation, and
 * recovery, and Mutation boundaries and initial readiness.
 */

export type TruncateHistory = {
  firstId: number
  rows: number
  replaceDuringPage: boolean
}

export function orderedSourceTruncateArbitrary() {
  return fc.record({
    firstId: fc.integer({ min: 1, max: 12 }),
    rows: fc.integer({ min: 2, max: 4 }),
    replaceDuringPage: fc.boolean(),
  })
}

type Request = 'page' | 'tie' | 'full source'
const requestRole = (options: LoadSubsetOptions): Request =>
  options.limit !== undefined ? 'page' : options.where ? 'tie' : 'full source'
const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
type OrderedPublication = {
  window: { offset: number; limit: number } | undefined
  rows: Array<number>
}
function watchOutcome(
  receipt: true | Promise<void>,
  readPublication: () => OrderedPublication,
) {
  let status: 'pending' | 'fulfilled' | 'rejected' =
    receipt === true ? 'fulfilled' : 'pending'
  let publication = receipt === true ? readPublication() : undefined
  if (receipt !== true)
    void receipt.then(
      () => {
        status = 'fulfilled'
        publication = readPublication()
      },
      () => (status = 'rejected'),
    )
  return {
    status: () => status,
    publication: () => publication,
  }
}
export const replacedWhileIssuing = 'page replaced its source before returning'
export const uninterrupted = 'uninterrupted page and tie settled synchronously'

// With replacement held, there is no public result to read. The full-source
// response contains the whole ascending source, so its first key is sufficient
// and replay adds no finite continuation. The model uses authored rows and
// physical request roles rather than the loader's boundary or generation.
export function modelOrderedSourceTruncate(history: TruncateHistory) {
  return {
    acquisitionsAtReturn: history.replaceDuringPage
      ? ['page']
      : ['page', 'tie'],
    readinessAtReturn: history.replaceDuringPage ? 'loading' : 'ready',
    rowsAtReturn: history.replaceDuringPage ? [] : [history.firstId],
    heldReplacement: history.replaceDuringPage,
    preloadBeforeRelease: history.replaceDuringPage ? 'pending' : 'fulfilled',
    acquire: history.replaceDuringPage
      ? ['full source', 'page', 'page']
      : ['page', 'tie'],
    readinessAfterSettlement: 'ready',
    preloadAfterSettlement: 'fulfilled',
    preloadPublication: {
      window: { offset: 0, limit: 1 },
      rows: [history.firstId],
    },
    rowsAfterSettlement: [history.firstId],
    cleanup: 'cleaned-up',
  }
}

type TruncateModel = ReturnType<typeof modelOrderedSourceTruncate>

function checkReceivingObservations(
  law: string,
  trace: ReadonlyArray<Observation>,
  expected: Record<string, unknown>,
): Verdict {
  for (const [checkpoint, value] of Object.entries(expected)) {
    const actual = trace.find((event) => event.checkpoint === checkpoint)?.value
    if (JSON.stringify(actual) !== JSON.stringify(value)) {
      return {
        kind: 'violation',
        law,
        checkpoint,
        difference: `observed ${JSON.stringify(actual)}, expected ${JSON.stringify(value)}`,
      }
    }
  }
  return { kind: 'pass' }
}

export function checkOrderedSourceTruncate(
  _history: TruncateHistory,
  trace: ReadonlyArray<Observation>,
  expected: TruncateModel,
): Verdict {
  return checkReceivingObservations(
    'Pre-truncate ordered requests start no continuation',
    trace,
    expected,
  )
}

export function reachedOrderedSourceTruncate(
  _history: TruncateHistory,
  trace: ReadonlyArray<Observation>,
): Array<string> {
  const ready = trace.some(
    (event) =>
      event.checkpoint === 'readinessAtReturn' && event.value === 'ready',
  )
  if (
    ready &&
    trace.some(
      (event) =>
        event.checkpoint === 'acquisitionsAtReturn' &&
        JSON.stringify(event.value) === JSON.stringify(['page', 'tie']),
    )
  ) {
    return [uninterrupted]
  }
  if (
    trace.some(
      (event) => event.checkpoint === 'heldReplacement' && event.value === true,
    )
  ) {
    return [replacedWhileIssuing]
  }
  return []
}

// The real on-demand Collection returns literal true from its first ordered
// page. On replacement, that same adapter call commits a truncate and holds
// each new acquisition until the host has reached the replacement checkpoint.
// It records acquisition options before answering and the public snapshot in
// the preload reaction. Node and Chromium drive these same cuts.
export async function driveOrderedSourceTruncate(
  history: TruncateHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const truth = Array.from({ length: history.rows }, (_, index) => ({
    id: history.firstId + index,
    rank: index + 1,
  }))
  const requests: Array<Request> = []
  const replacement = { commitReturned: false, replayReleased: false }
  let replacedAt: number | undefined
  let releaseReplay!: () => void
  const replay = new Promise<void>((resolve) => {
    releaseReplay = resolve
  })
  const source = createCollection({
    getKey: (row: (typeof truth)[number]) => row.id,
    syncMode: 'on-demand',
    autoIndex: 'eager',
    defaultIndexType: BTreeIndex,
    sync: {
      sync({ begin, write, commit, truncate, markReady }) {
        markReady()
        return {
          loadSubset(options) {
            requests.push(requestRole(options))
            if (replacedAt !== undefined)
              return replacement.replayReleased ? true : replay
            if (requests.length !== 1) return true
            begin()
            if (history.replaceDuringPage) {
              replacedAt = requests.length
              truncate({ markReady: false })
            }
            for (const value of history.replaceDuringPage
              ? truth
              : truth.slice(0, 1)) {
              write({ type: 'insert', value })
            }
            const receipt = commit()
            replacement.commitReturned =
              replacedAt === requests.length && receipt === true
            return receipt
          },
        }
      },
    },
  })
  const live = createLiveQueryCollection((q) =>
    q
      .from({ row: source })
      .orderBy(({ row }) => row.rank)
      .limit(1),
  )
  const readPublication = () => ({
    window: live.utils.getWindow(),
    rows: live.toArray.map(({ id }) => id),
  })
  try {
    const preload = live.preload()
    const preloadOutcome = watchOutcome(preload, readPublication)
    observe('acquisitionsAtReturn', [...requests])
    observe('readinessAtReturn', live.status)
    observe(
      'rowsAtReturn',
      live.toArray.map(({ id }) => id),
    )
    await nextTask()
    observe(
      'heldReplacement',
      replacement.commitReturned &&
        !replacement.replayReleased &&
        requests.includes('full source') &&
        live.toArray.length === 0,
    )
    observe('preloadBeforeRelease', preloadOutcome.status())
    replacement.replayReleased = true
    releaseReplay()
    // The controlled source has answered every request at this point. Its
    // responses and all resulting graph jobs run before the following host task.
    await Promise.race([preload, nextTask()])
    await nextTask()
    observe('acquire', [...requests].sort())
    observe('readinessAfterSettlement', live.status)
    observe('preloadAfterSettlement', preloadOutcome.status())
    observe('preloadPublication', preloadOutcome.publication())
    observe(
      'rowsAfterSettlement',
      live.toArray.map(({ id }) => id),
    )
  } finally {
    replacement.replayReleased = true
    releaseReplay()
    try {
      await live.cleanup()
      observe('cleanup', live.status)
    } catch (error: unknown) {
      observe('cleanup', { error: String(error) })
    }
    await source.cleanup()
  }
}

/**
 * A synchronous refill may already have returned from the adapter when a
 * local index read starts an explicit widening. Its unfinished fetching
 * blocks the refill's staged tie until that request settles. This is the
 * ordered-request settlement and continuation law in ARCHITECTURE.md.
 */
export type WideningHistory = {
  firstId: number
  width: number
  widenWhileReading: boolean
}

export function orderedSourceWideningArbitrary() {
  return fc.record({
    firstId: fc.integer({ min: 1, max: 12 }),
    width: fc.integer({ min: 2, max: 4 }),
    widenWhileReading: fc.boolean(),
  })
}

export const stagedTieWithHeldPage = 'local read starts a held ordered widening'

// The first page's row is filtered by the join. The second source row is
// already installed, but the ordinary refill must prove its ordered range.
// Only the widening can start a page from inside that refill's local read.
// While its answer is held, no tie for the refill's new boundary may issue.
export function modelOrderedSourceWidening(history: WideningHistory) {
  const publication = {
    window: { offset: 0, limit: history.widenWhileReading ? history.width : 1 },
    rows: [history.firstId + 1],
  }
  return {
    heldWidening: history.widenWhileReading,
    requestsBeforeRelease: history.widenWhileReading
      ? [
          ['page', 1],
          ['tie', null],
          ['page', 1],
          ['page', history.width],
        ]
      : [
          ['page', 1],
          ['tie', null],
          ['page', 1],
          ['tie', null],
        ],
    windowBeforeRelease: 1,
    preloadBeforeRelease: history.widenWhileReading ? 'pending' : 'fulfilled',
    wideningBeforeRelease: history.widenWhileReading
      ? 'pending'
      : 'not requested',
    rankTwoTieBeforeRelease: !history.widenWhileReading,
    rankTwoTieAfterRelease: true,
    preloadAfterSettlement: 'fulfilled',
    preloadPublication: {
      window: { offset: 0, limit: 1 },
      rows: publication.rows,
    },
    wideningAfterSettlement: history.widenWhileReading
      ? 'fulfilled'
      : 'not requested',
    wideningPublication: history.widenWhileReading ? publication : undefined,
    windowAfterSettlement: history.widenWhileReading ? history.width : 1,
    rowsAfterSettlement: [history.firstId + 1],
  }
}

export function checkOrderedSourceWidening(
  _history: WideningHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof modelOrderedSourceWidening>,
): Verdict {
  return checkReceivingObservations(
    'An ordered tie waits behind a pending page',
    trace,
    expected,
  )
}

export function reachedOrderedSourceWidening(
  _history: WideningHistory,
  trace: ReadonlyArray<Observation>,
): Array<string> {
  return trace.some(
    (event) => event.checkpoint === 'heldWidening' && event.value === true,
  )
    ? [stagedTieWithHeldPage]
    : []
}

// Let the actual index compute its own keys. Its observation callback calls
// the public setWindow API after the adapter returned true for the refill and
// before the loader has staged the tie. The controlled adapter holds only the
// page that setWindow starts. No private loader field is written or observed.
export async function driveOrderedSourceWidening(
  history: WideningHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const firstPage = createDeferred()
  const widening = createDeferred()
  const requests: Array<[Request, number | null]> = []
  const ties: Array<number> = []
  let armed = false
  let insideWidening = false
  let heldWidening = false
  let move: true | Promise<void> | undefined
  let moveOutcome: ReturnType<typeof watchOutcome> | undefined
  const readMoveOutcome = () => moveOutcome?.status() ?? 'not requested'
  const isWideningHeld = () => heldWidening && move instanceof Promise
  class ObservedIndex extends BTreeIndex<number> {
    takeFromStart(...args: Parameters<BTreeIndex<number>['takeFromStart']>) {
      const keys = super.takeFromStart(...args)
      if (armed) {
        armed = false
        readCallback()
      }
      return keys
    }
  }
  const source = createCollection({
    getKey: (row: { id: number; rank: number }) => row.id,
    syncMode: 'on-demand',
    autoIndex: 'eager',
    defaultIndexType: ObservedIndex,
    sync: {
      sync({ begin, write, commit, markReady }) {
        markReady()
        return {
          loadSubset(options) {
            const role = requestRole(options)
            requests.push([role, options.limit ?? null])
            if (role === 'tie' && options.where) {
              for (const rank of [1, 2])
                if (
                  evaluateReferenceExpression(options.where, { rank }) === true
                )
                  ties.push(rank)
            }
            if (requests.length === 1) {
              begin()
              // The first row satisfies the page, and the second arrives as
              // a live source row outside that page's proven range.
              write({ type: 'insert', value: { id: history.firstId, rank: 1 } })
              write({
                type: 'insert',
                value: { id: history.firstId + 1, rank: 2 },
              })
              const receipt = commit()
              return receipt === true
                ? firstPage.promise
                : receipt.then(() => firstPage.promise)
            }
            if (requests.length === 3 && history.widenWhileReading) armed = true
            if (insideWidening && role === 'page') {
              heldWidening = true
              return widening.promise
            }
            return true
          },
        }
      },
    },
  })
  const markers = createCollection({
    getKey: (row: { id: number }) => row.id,
    autoIndex: 'eager',
    defaultIndexType: BTreeIndex,
    sync: {
      sync({ begin, write, commit, markReady }) {
        begin()
        write({ type: 'insert', value: { id: history.firstId } })
        commit()
        markReady()
      },
    },
  })
  const live = createLiveQueryCollection((q) =>
    q
      .from({ row: source })
      .leftJoin({ marker: markers }, ({ row, marker }) => eq(row.id, marker.id))
      .where(({ marker }) => isUndefined(marker.id))
      .orderBy(({ row }) => row.rank)
      .limit(1),
  )
  const readPublication = () => ({
    window: live.utils.getWindow(),
    rows: live.toArray.map(({ row }) => row.id),
  })
  function readCallback() {
    insideWidening = true
    try {
      move = live.utils.setWindow({ limit: history.width })
      moveOutcome = watchOutcome(move, readPublication)
    } finally {
      insideWidening = false
    }
  }
  try {
    const preload = live.preload()
    const preloadOutcome = watchOutcome(preload, readPublication)
    firstPage.resolve()
    await nextTask()
    observe('heldWidening', isWideningHeld())
    observe('requestsBeforeRelease', [...requests])
    observe('windowBeforeRelease', live.utils.getWindow()?.limit)
    observe('preloadBeforeRelease', preloadOutcome.status())
    observe('wideningBeforeRelease', readMoveOutcome())
    observe('rankTwoTieBeforeRelease', ties.includes(2))
    widening.resolve()
    await Promise.race([Promise.all([preload, move]), nextTask()])
    await nextTask()
    observe('rankTwoTieAfterRelease', ties.includes(2))
    observe('preloadAfterSettlement', preloadOutcome.status())
    observe('preloadPublication', preloadOutcome.publication())
    observe('wideningAfterSettlement', readMoveOutcome())
    observe('wideningPublication', moveOutcome?.publication())
    observe('windowAfterSettlement', live.utils.getWindow()?.limit)
    observe(
      'rowsAfterSettlement',
      live.toArray.map(({ row }) => row.id),
    )
  } finally {
    firstPage.resolve()
    widening.resolve()
    await live.cleanup()
    await source.cleanup()
    await markers.cleanup()
  }
}

export const orderedSourceReadEndings = [
  'current read',
  'replaced read returns',
  'replaced read throws',
] as const
export const orderedSourceReadLaw =
  'A read retired by a truncate cannot establish a cursor or fail the replacement'

export type OrderedSourceReadHistory = {
  id: number
  rank: number
  replacementDelta: number
  ending: (typeof orderedSourceReadEndings)[number]
}

export const orderedSourceReadArbitrary = () =>
  fc.record({
    id: fc.integer({ min: 1, max: 12 }),
    rank: fc.integer({ min: 5, max: 20 }),
    replacementDelta: fc.integer({ min: 1, max: 4 }),
    ending: fc.constantFrom(...orderedSourceReadEndings),
  })

// A truncate discards the prior cursor. The next finite acquisition asks for
// the prefix even if the old read found a row or threw. An uninterrupted read
// instead establishes the tie at its first row. These provider observations
// derive from the authored replacement and acquisition order, not loader state.
export function modelOrderedSourceRead({
  rank,
  replacementDelta,
  ending,
}: OrderedSourceReadHistory) {
  const replaced = ending !== 'current read'
  const firstPage = { role: 'page', limit: 1, cursor: false, offset: 0 }
  return {
    'ordered read completed': {
      replaced,
      sourceRank: replaced ? rank - replacementDelta : rank,
      threw: false,
    },
    'next provider request': [
      firstPage,
      replaced
        ? firstPage
        : { role: 'tie', limit: null, cursor: false, offset: null },
    ],
  }
}

export function checkOrderedSourceRead(
  _history: OrderedSourceReadHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof modelOrderedSourceRead>,
): Verdict {
  return checkReceivingObservations(orderedSourceReadLaw, trace, expected)
}

export function reachedOrderedSourceRead(
  { ending }: OrderedSourceReadHistory,
  trace: ReadonlyArray<Observation>,
): Array<string> {
  const cut = trace.find(
    ({ checkpoint }) => checkpoint === 'ordered read entered',
  )?.value as
    { read?: boolean; replaced?: boolean; faultRaised?: boolean } | undefined
  return cut?.read === true &&
    cut.replaced === (ending !== 'current read') &&
    cut.faultRaised === (ending === 'replaced read throws')
    ? [ending]
    : []
}

// The real Collection subscription constructs the acquisition options. Its
// actual index takes the ordered keys, then can commit a truncate before those
// keys return to the settling request. Observe whether the next finite request
// receives a cursor even though the source replaced the row under the old read.
export async function driveOrderedSourceRead(
  { id, rank, replacementDelta, ending }: OrderedSourceReadHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  type Row = { id: number; rank: number }
  let sync!: Parameters<SyncConfig<Row, number>['sync']>[0]
  const held = createDeferred()
  const read = {
    armed: false,
    read: false,
    replaced: false,
    faultRaised: false,
  }
  const fault = new Error('The retired ordered read failed')
  class ReadIndex extends BTreeIndex<number> {
    override takeFromStart(
      ...args: Parameters<BTreeIndex<number>['takeFromStart']>
    ) {
      const keys = super.takeFromStart(...args)
      if (read.armed) {
        read.armed = false
        read.read = true
        if (ending !== 'current read') {
          read.replaced = true
          sync.begin()
          sync.truncate({ markReady: false })
          sync.write({
            type: 'insert',
            value: { id, rank: rank - replacementDelta },
          })
          sync.commit()
          if (ending === 'replaced read throws') {
            read.faultRaised = true
            throw fault
          }
        }
      }
      return keys
    }
  }
  const requests: Array<{
    role: Request
    limit: number | null
    cursor: boolean
    offset: number | null
  }> = []
  const source = createCollection({
    getKey: (row: Row) => row.id,
    syncMode: 'on-demand',
    autoIndex: 'eager',
    defaultIndexType: ReadIndex,
    sync: {
      sync(params) {
        sync = params
        params.begin()
        params.write({ type: 'insert', value: { id, rank } })
        params.commit()
        params.markReady()
        return {
          loadSubset(options) {
            requests.push({
              role: requestRole(options),
              limit: options.limit ?? null,
              cursor: options.cursor !== undefined,
              offset: options.offset ?? null,
            })
            if (requests.length === 1) {
              read.armed = true
              return true
            }
            return held.promise
          },
        }
      },
    },
  })
  const subscription = source.subscribeChanges(() => {}, {
    includeInitialState: false,
  })
  const index = source.createIndex((row) => row.rank, { indexType: ReadIndex })
  const loader = new OrderedSourceLoader(
    createOrderByInfo({ index }),
    subscription,
    'row',
    () => {},
    () => false,
    () => 0,
  )
  const stop = source.on('truncate', () => loader.resetCursor())
  try {
    let threw = false
    try {
      loader.start()
    } catch (error) {
      if (error !== fault) throw error
      threw = true
    }
    observe('ordered read entered', {
      read: read.read,
      replaced: read.replaced,
      faultRaised: read.faultRaised,
    })
    observe('ordered read completed', {
      replaced: read.replaced,
      sourceRank: source.get(id)?.rank,
      threw,
    })
    loader.loadMore(1)
    observe('next provider request', [...requests])
  } finally {
    loader.dispose()
    subscription.unsubscribe()
    stop()
    held.resolve()
    await source.cleanup()
  }
}
