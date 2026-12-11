import { setImmediate as flushPromises } from 'node:timers/promises'
import * as fc from 'fast-check'
import { createDeferred } from '../../src/deferred.js'
import { oracleProperty, pass, violation } from '../oracle-config.js'
import { evaluateReferenceExpression } from '../reference-expression-oracle.js'
import type * as DbModule from '../../src/index.js'
import type { Collection } from '../../src/collection/index.js'
import type {
  ChangeMessage,
  LoadSubsetOptions,
  SyncConfig,
} from '../../src/types.js'
import type { Observation, Verdict } from '../oracle-config.js'

/**
 * Atomic window publication and ARCHITECTURE laws 6–10 require an ordered
 * query to show its complete window when preload or a move succeeds.
 * A pending or failed move retains the last complete window. A separately
 * failed replay retains it until current demand applies on a later replay.
 * A canceled response cannot settle that later replay or change the failed
 * window's rejection. A Collection facade keeps its identity while its
 * bucket remains active.
 *
 * The model recomputes the window from authored parent/child rows at each
 * cut. It never reads a production cursor, route, replay or loading flag.
 * The provider fixture returns only matching rows. Two sibling includes use
 * distinct correlation domains, so the driver can settle their acquisitions
 * independently, including when both plans read the same Collection. A move
 * also tests the opposite boundary: retired demand must release publication
 * while its obsolete provider response is still held. Core and actual Query
 * use the same model and check. Only core authors truncates.
 */
type Form = 'array' | 'singleton' | 'facade'
type Action =
  | 'change-window'
  | 'reuse-demand'
  | 'reject-reused-demand'
  | 'move-past-upstream-demand'
  | 'move-past-failed-upstream-demand'
  | 'admit-upstream-during-move'
  | 'retire-demand'
  | 'supersede-demand'
  | 'supersede-retained-demand'
  | 'supersede-after-sibling-failure'
  | 'fail-progressive-include'
  | 'move-after-cached-shrink'
  | 'fail-window'
  | 'retry-failed-window'
  | 'retry-after-include-replay'
  | 'replace-replay'
type Outcome = 'success' | 'failure'
type Branch = 'primary' | 'sibling'
type SiblingOrder = {
  source: 'shared' | 'separate'
  first: Branch
  firstFails?: boolean
}
type Window = { offset: number; limit: number }
type History = {
  form: Form
  action: Action
  width: number
  shift: number
  descending: boolean
  version: number
  obsolete: Outcome
  siblings?: SiblingOrder
}
type Child = { id: number; parentId: number; value: number }
type ChildValue = Pick<Child, 'id' | 'value'>
type Facade = Pick<
  Collection<ChildValue>,
  'toArray' | 'entries' | 'subscribeChanges'
>

// The dynamic projection crosses the query builder's static include types.
// Inspect the actual runtime result so a wrong shape cannot collapse to [].
function isFacade(value: unknown): value is Facade {
  return (
    typeof value === 'object' &&
    value !== null &&
    'subscribeChanges' in value &&
    typeof value.subscribeChanges === 'function' &&
    'entries' in value &&
    typeof value.entries === 'function' &&
    'toArray' in value &&
    Array.isArray(value.toArray)
  )
}

function readChild(value: unknown): ChildValue {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('id' in value) ||
    typeof value.id !== 'number' ||
    !('value' in value) ||
    typeof value.value !== 'number'
  )
    throw new Error('Include publication did not contain a child row')
  return { id: value.id, value: value.value }
}
type PublicRow = {
  id: number
  children: Array<ChildValue>
  siblings?: Array<ChildValue>
  facade?: number
}
type Cut =
  | 'initial-held'
  | 'preload'
  | 'before-move'
  | 'cached-shrink'
  | 'move-receipt'
  | 'move-returned'
  | 'move-held'
  | 'superseded-window-held'
  | 'superseded-window-receipt'
  | 'first-include-settled'
  | 'failed-sibling-held'
  | 'retired-include-response'
  | 'progressive-include-failed'
  | 'move-settled'
  | 'retry-held'
  | 'retry-receipt'
  | 'retry-settled'
  | 'replay-held'
  | 'replay-failed'
  | 'successor-held'
  | 'obsolete-response'
  | 'quiet-recovery'

type Snapshot = {
  page: Array<PublicRow>
  downstream: Array<PublicRow>
  window?: Window
  readiness: boolean
  obsoleteError: boolean
  requestError: boolean
  operation?: 'pending' | 'resolved' | 'own-error' | 'other-error'
  supersededOperation?: 'pending' | 'resolved' | 'rejected' | 'own-error'
}
type ObservedPublication = {
  view: 'root' | 'facade' | 'downstream'
  rows: Array<PublicRow>
}
// An emitted facade value is a live handle. Judge its identity in parent
// payloads and judge child values through that facade's own subscriber.
type DeliveryRow = PublicRow | ChildValue
type ReadRow = { id: number; nested: unknown; siblingRows: unknown }
type Delivery = {
  receiver: string
  rows: Array<[string | number, DeliveryRow]>
  changes?: Array<{
    type: ChangeMessage['type']
    key: string | number
    value: DeliveryRow
    previousValue?: DeliveryRow
  }>
}

type Db = Pick<
  typeof DbModule,
  | 'BasicIndex'
  | 'createCollection'
  | 'createLiveQueryCollection'
  | 'eq'
  | 'include'
  | 'materialize'
  | 'toArray'
>

const indexed = (db: Db) => ({
  autoIndex: 'eager' as const,
  defaultIndexType: db.BasicIndex,
})
const parentIds = [1, 2, 3, 4, 5, 6]
const siblingKey = (parentId: number) => parentId + parentIds.length
const childRows = (version: number, keys = parentIds) =>
  keys.map((parentId) => ({
    parentId,
    id: 100 + parentId,
    value: version * 100 + parentId,
  }))

function expectedRows(
  history: History,
  window: Window,
  version: number,
  sharedKey?: number,
): Array<PublicRow> {
  const ordered = history.descending ? [...parentIds].reverse() : parentIds
  const select = (rows: Array<Child>, key: number) =>
    rows
      .filter(({ parentId }) => parentId === key)
      .map(({ id, value }) => ({ id, value }))
  const children = childRows(version)
  const siblings =
    history.siblings && childRows(version, parentIds.map(siblingKey))
  return ordered
    .slice(window.offset, window.offset + window.limit)
    .map((id) => ({
      id,
      children: select(children, sharedKey ?? id),
      siblings: siblings && select(siblings, siblingKey(id)),
    }))
}

function model(history: History) {
  const beforeMoveWindow = { offset: 0, limit: history.width }
  const original = { offset: 0, limit: initialLimit(history) }
  const moved = { ...beforeMoveWindow, offset: history.shift }
  const ordered = history.descending ? [...parentIds].reverse() : parentIds
  const orderedOverlap = history.action === 'reuse-demand'
  const initial = expectedRows(
    history,
    original,
    0,
    changesCorrelation(history) ? ordered[0] : undefined,
  )
  const beforeMove = changesCorrelation(history)
    ? initial.map((parent) => ({ ...parent, children: [] }))
    : initial.slice(0, history.width)
  return {
    original,
    beforeMoveWindow,
    moved,
    initial,
    beforeMove,
    retryRows: retriesWindow(history)
      ? expectedRows(history, moved, 0)
      : undefined,
    settled:
      history.action === 'fail-progressive-include' ||
      history.action === 'reject-reused-demand'
        ? beforeMove
        : expectedRows(
            history,
            movesWindow(history) ? moved : original,
            history.action === 'replace-replay' ? history.version + 2 : 0,
            orderedOverlap ? ordered[2] : undefined,
          ),
  }
}

function retriesWindow(history: History) {
  return (
    history.action === 'retry-failed-window' ||
    history.action === 'retry-after-include-replay'
  )
}

function movesWindow(history: History) {
  return (
    history.action === 'change-window' ||
    history.action === 'move-after-cached-shrink' ||
    supersedesWindow(history) ||
    history.action === 'supersede-after-sibling-failure' ||
    history.action === 'reuse-demand' ||
    history.action === 'reject-reused-demand' ||
    history.action === 'move-past-upstream-demand' ||
    history.action === 'move-past-failed-upstream-demand' ||
    history.action === 'admit-upstream-during-move' ||
    history.action === 'retire-demand'
  )
}

function initialLimit(history: History) {
  return history.width + Number(history.action === 'move-after-cached-shrink')
}

function changesCorrelation(history: History) {
  return (
    history.action === 'reuse-demand' ||
    history.action === 'reject-reused-demand' ||
    history.action === 'retire-demand' ||
    history.action === 'fail-progressive-include'
  )
}

function supersedesWindow(history: History) {
  return (
    history.action === 'supersede-demand' ||
    history.action === 'supersede-retained-demand'
  )
}

function participantState(history: History) {
  if (history.action === 'admit-upstream-during-move')
    return 'upstream-demand-admitted-during-move'
  if (history.action === 'supersede-after-sibling-failure')
    return `${history.siblings!.source}-supersede-after-sibling-failure`
  const { siblings } = history
  if (siblings)
    return `${siblings.source}-${siblings.first}-first-${siblings.firstFails ? 'early-failure' : history.action === 'fail-window' ? 'failure' : 'success'}`
  if (history.action === 'retire-demand')
    return `retired-include-${history.obsolete}`
  if (history.action === 'supersede-demand')
    return `superseded-window-${history.obsolete}`
  if (history.action === 'supersede-retained-demand')
    return 'superseded-window-retains-acquisition'
  if (history.action === 'fail-progressive-include')
    return 'progressive-include-failure'
  if (history.action === 'move-after-cached-shrink')
    return 'new-acquisition-after-covered-shrink'
  return undefined
}

function reusedDemandState(history: History) {
  if (history.action === 'reuse-demand') return 'reused-demand'
  if (history.action === 'reject-reused-demand')
    return 'reused-demand-rejection'
  return undefined
}

type Provide = (
  options: Pick<
    LoadSubsetOptions,
    'where' | 'signal' | 'subscription' | 'refetch'
  >,
) => Promise<Array<Child>>

// Judge the injected Error as a host observation. Leave unrelated host
// failures to Vitest and restore its listener at the end of this delivery.
async function observeEscapedRejection(
  error: Error,
  deliver: () => Promise<void>,
) {
  const onRunnerRejection = process
    .listeners('unhandledRejection')
    .find((listener) => listener.name === 'vitestUnhandledRejectionHandler')
  let escaped = false
  const onRejection = (reason: unknown, promise: Promise<unknown>) => {
    if (reason === error) escaped = true
    else onRunnerRejection?.(reason, promise)
  }
  if (onRunnerRejection) process.off('unhandledRejection', onRunnerRejection)
  process.on('unhandledRejection', onRejection)
  try {
    await deliver()
    return escaped
  } finally {
    process.off('unhandledRejection', onRejection)
    if (onRunnerRejection) process.on('unhandledRejection', onRunnerRejection)
  }
}
export type IncludePublicationProvider = (provide: Provide) => {
  collection: Collection<Child>
  truncate?: () => void | Promise<void>
  cleanup: () => void | Promise<void>
}

export const controlledIncludeProvider =
  (db: Db): IncludePublicationProvider =>
  (provide) => {
    let operations!: Parameters<SyncConfig<Child>['sync']>[0]
    const collection = db.createCollection<Child>({
      ...indexed(db),
      getKey: (child: Child) => child.id,
      syncMode: 'on-demand',
      sync: {
        sync(sync) {
          operations = sync
          sync.markReady()
          return {
            async loadSubset(options) {
              const rows = await provide(options)
              if (options.signal?.aborted) return
              sync.begin()
              for (const value of rows) {
                sync.write({
                  type: collection.has(value.id) ? 'update' : 'insert',
                  value,
                })
              }
              await sync.commit()
            },
          }
        },
      },
    })
    return {
      collection,
      truncate() {
        operations.begin()
        operations.truncate()
        const applied = operations.commit()
        return applied === true ? undefined : applied
      },
      cleanup: () => collection.cleanup(),
    }
  }

async function drive(
  history: History,
  observe: (checkpoint: string, value: unknown) => void,
  createProvider: IncludePublicationProvider,
  db: Db,
) {
  const {
    createCollection,
    createLiveQueryCollection,
    eq,
    include,
    materialize,
    toArray,
  } = db
  const requested = { offset: history.shift, limit: history.width }
  let gate = createDeferred<void>()
  let siblingGate: typeof gate | undefined
  const allGates = [gate]
  let version = 0
  const rearm = () => {
    gate = createDeferred<void>()
    allGates.push(gate)
    return gate
  }
  type Request = {
    gate: typeof gate
    keys: Array<number>
    signal: AbortSignal | undefined
    response?: Outcome
  }
  const requests: Array<Request> = []
  const siblingKeys = parentIds.map(siblingKey)
  const upstreamKey = 2 * parentIds.length + 1
  const upstreamDuringMove = history.action === 'admit-upstream-during-move'
  const failedUpstream = history.action === 'move-past-failed-upstream-demand'
  const upstreamInclude =
    upstreamDuringMove ||
    failedUpstream ||
    history.action === 'move-past-upstream-demand'
  const provide =
    (availableKeys: Array<number>): Provide =>
    async ({ where, signal }) => {
      const rows = childRows(version, availableKeys).filter(
        (row) => !where || evaluateReferenceExpression(where, row) === true,
      )
      const keys = rows.map(({ parentId }) => parentId)
      const heldBy =
        siblingGate && keys[0]! > parentIds.length && keys[0]! < upstreamKey
          ? siblingGate
          : gate
      const request: Request = { gate: heldBy, keys, signal }
      requests.push(request)
      try {
        await heldBy.promise
        request.response = 'success'
      } catch (error) {
        request.response = 'failure'
        throw error
      }
      return signal?.aborted ? [] : rows
    }
  const provider = createProvider(
    provide(
      history.siblings?.source === 'shared'
        ? [...parentIds, ...siblingKeys]
        : upstreamInclude
          ? [...parentIds, upstreamKey]
          : parentIds,
    ),
  )
  const siblingProvider =
    history.siblings?.source === 'separate'
      ? createProvider(provide(siblingKeys))
      : provider
  const ordered = history.descending ? [...parentIds].reverse() : parentIds
  type Parent = { id: number; childKey: number; siblingKey: number }
  let parentSync!: Parameters<SyncConfig<Parent>['sync']>[0]
  const parents = createCollection<Parent>({
    ...indexed(db),
    getKey: (parent) => parent.id,
    sync: {
      sync(sync) {
        parentSync = sync
        const { begin, write, commit, markReady } = sync
        begin()
        for (const id of parentIds) {
          const childKey =
            changesCorrelation(history) && id === ordered[1] ? ordered[0]! : id
          write({
            type: 'insert',
            value: { id, childKey, siblingKey: siblingKey(id) },
          })
        }
        commit()
        markReady()
      },
    },
  })
  const direction = history.descending ? 'desc' : 'asc'
  const page = createLiveQueryCollection((q) => {
    const source = q.from({ parent: parents })
    // The inherited top-K contains all authored parents. Its own ordering
    // must not tie discarded routes to the outer movable window.
    const routed = failedUpstream
      ? source
          .orderBy(({ parent }) => parent.id, direction)
          .limit(parentIds.length)
      : upstreamInclude
        ? source
        : source
            .orderBy(({ parent }) => parent.id, direction)
            .limit(initialLimit(history))
    const included = routed.select(({ parent }) => {
      const children = q
        .from({ child: provider.collection })
        .where(({ child }) => eq(child.parentId, parent.childKey))
        .select(({ child }) => ({ id: child.id, value: child.value }))
      const nested =
        history.form === 'facade'
          ? include(children)
          : history.form === 'singleton'
            ? materialize(children.findOne())
            : toArray(children)
      const siblingRows =
        history.siblings && !upstreamDuringMove
          ? toArray(
              q
                .from({ sibling: siblingProvider.collection })
                .where(({ sibling }) => eq(sibling.parentId, parent.siblingKey))
                .select(({ sibling }) => ({
                  id: sibling.id,
                  value: sibling.value,
                })),
            )
          : undefined
      return {
        id: parent.id,
        nested,
        siblingRows,
        siblingKey: parent.siblingKey,
      }
    })
    return upstreamInclude
      ? q
          .from({ row: included })
          .orderBy(({ row }) => row.id, direction)
          .limit(initialLimit(history))
          .select(({ row }) => ({
            id: row.id,
            nested: row.nested,
            siblingRows: upstreamDuringMove
              ? toArray(
                  q
                    .from({ sibling: siblingProvider.collection })
                    .where(({ sibling }) =>
                      eq(sibling.parentId, row.siblingKey),
                    )
                    .select(({ sibling }) => ({
                      id: sibling.id,
                      value: sibling.value,
                    })),
                )
              : row.siblingRows,
          }))
      : included
  })
  const downstream = createLiveQueryCollection((q) =>
    q
      .from({ row: page })
      .orderBy(({ row }) => row.id, direction)
      .select(({ row }) => ({
        id: row.id,
        nested: row.nested,
        siblingRows: row.siblingRows,
      })),
  )
  const facades = new Map<object, number>()
  const deliverySubscriptions: Array<{ unsubscribe: () => void }> = []
  const readEstablished = new Map<string, () => Delivery['rows']>()
  const read = (rows: ReadonlyArray<ReadRow>): Array<PublicRow> =>
    rows.map(({ id, nested, siblingRows }) => {
      const facade = isFacade(nested) ? nested : undefined
      if (facade && !facades.has(facade)) facades.set(facade, facades.size + 1)
      const children: ReadonlyArray<unknown> =
        facade?.toArray ??
        (Array.isArray(nested) ? nested : nested === undefined ? [] : [nested])
      return {
        id,
        children: children.map(readChild),
        siblings: Array.isArray(siblingRows)
          ? siblingRows.map(readChild)
          : undefined,
        facade: facade ? facades.get(facade) : undefined,
      }
    })
  const record = (
    view: ObservedPublication['view'],
    rows: ReadonlyArray<ReadRow>,
  ) =>
    observe('publication', {
      view,
      rows: read(rows),
    } satisfies ObservedPublication)
  function listen<Row extends object>(
    receiver: string,
    collection: Pick<Collection<Row>, 'entries' | 'subscribeChanges'>,
    normalize: (row: Row) => DeliveryRow,
    onChanges: () => void,
  ) {
    const rows = () =>
      Array.from(
        collection.entries(),
        ([key, row]): [string | number, DeliveryRow] => [key, normalize(row)],
      )
    observe('delivery', {
      receiver,
      rows: rows(),
    } satisfies Delivery)
    readEstablished.set(receiver, rows)
    return collection.subscribeChanges(
      (changes) => {
        onChanges()
        observe('delivery', {
          receiver,
          rows: rows(),
          changes: changes.map(({ type, key, value, previousValue }) => ({
            type,
            key,
            value: normalize(value),
            previousValue:
              previousValue === undefined
                ? undefined
                : normalize(previousValue),
          })),
        } satisfies Delivery)
      },
      { includeInitialState: false },
    )
  }
  const parentValue = (row: ReadRow) => {
    const parent = read([row])[0]!
    return parent.facade === undefined ? parent : { ...parent, children: [] }
  }
  const rootSubscription = page.subscribeChanges(() =>
    record('root', page.toArray),
  )
  const downstreamSubscription = downstream.subscribeChanges(() =>
    record('downstream', downstream.toArray),
  )
  let operation: Snapshot['operation'] = 'pending'
  let supersededOperation: Snapshot['supersededOperation']
  let recording = true
  const moveIsPending = () => operation === 'pending'
  const failure = new Error('held include acquisition failed')
  const obsoleteFailure = new Error('obsolete include failure')
  const move = (cut: 'move-receipt' | 'retry-receipt' = 'move-receipt') => {
    const fail = (error: unknown) => {
      operation = error === failure ? 'own-error' : 'other-error'
      capture(cut)
    }
    try {
      return Promise.resolve(page.utils.setWindow(requested)).then(() => {
        operation = 'resolved'
        capture(cut)
      }, fail)
    } catch (error) {
      fail(error)
      return Promise.resolve()
    }
  }
  const capture = (cut: Cut) => {
    if (!recording) return
    const pageRows = read(page.toArray)
    const activeReceivers = new Set(['root', 'downstream'])
    for (const { facade } of pageRows)
      if (facade !== undefined) activeReceivers.add(`facade ${facade}`)
    for (const [receiver, readRows] of readEstablished) {
      if (activeReceivers.has(receiver))
        observe('delivery-at-cut', {
          receiver,
          rows: readRows(),
        } satisfies Delivery)
    }
    observe(cut, {
      page: pageRows,
      downstream: read(downstream.toArray),
      window: page.utils.getWindow(),
      readiness: page.isReady(),
      obsoleteError:
        page.health.error?.errors.some(
          ({ cause }) => cause === obsoleteFailure,
        ) ?? false,
      requestError: page.health.error !== null,
      operation,
      supersededOperation,
    } satisfies Snapshot)
  }
  const held = (cut: Cut) => {
    const current = requests.filter(
      (request) => request.gate === gate && !request.signal?.aborted,
    )
    if (current.some(({ keys }) => keys.length > 0)) {
      observe('reach', cut)
    }
    capture(cut)
  }

  try {
    const preload = Promise.all(
      (
        [
          ['root', page],
          ['downstream', downstream],
        ] as const
      ).map(([view, collection]) =>
        Promise.resolve()
          .then(() => collection.preload())
          .then(() => {
            if (recording)
              observe('preload-receipt', {
                view,
                rows: read(collection.toArray),
              })
          })
          .catch(() => {
            if (recording) observe('preload-rejected', view)
          }),
      ),
    )
    await flushPromises()
    held('initial-held')
    gate.resolve()
    // The fixture has supplied every initial response and owns no later
    // scheduled delivery. Observe a stalled preload before closing it.
    const preloadsSettled = await Promise.race([
      preload.then(() => true),
      flushPromises().then(() => false),
    ])
    capture('preload')
    if (!preloadsSettled) return
    // An established consumer takes the Collection's current entries as its
    // starting snapshot, then folds each delivered batch by public key.
    deliverySubscriptions.push(
      listen('root', page, parentValue, () => {}),
      listen('downstream', downstream, parentValue, () => {}),
    )
    // Two parents can share a facade and therefore its event stream.
    for (const nested of new Set(page.toArray.map((row) => row.nested))) {
      if (isFacade(nested)) {
        deliverySubscriptions.push(
          listen(`facade ${facades.get(nested)}`, nested, readChild, () =>
            record('facade', page.toArray),
          ),
        )
      }
    }
    if (history.action !== 'replace-replay') {
      rearm()
      if (history.action === 'supersede-after-sibling-failure') {
        const oldPrimary = gate
        const oldSibling = (siblingGate = createDeferred<void>())
        allGates.push(oldSibling)
        supersededOperation = 'pending'
        const earlier = Promise.resolve(
          page.utils.setWindow({ offset: history.width, limit: history.width }),
        ).then(
          () => {
            supersededOperation = 'resolved'
          },
          (error: unknown) => {
            supersededOperation = error === failure ? 'own-error' : 'rejected'
          },
        )
        await flushPromises()
        const failed = requests.find((request) => request.gate === oldPrimary)
        const stillHeld = requests.find(
          (request) => request.gate === oldSibling,
        )
        oldPrimary.reject(failure)
        await flushPromises()
        if (
          failed?.response === 'failure' &&
          stillHeld &&
          stillHeld.response === undefined &&
          !stillHeld.signal?.aborted
        )
          observe('reach', participantState(history))
        capture('failed-sibling-held')
        rearm()
        siblingGate = createDeferred<void>()
        allGates.push(siblingGate)
        const pending = move()
        capture('move-returned')
        await flushPromises()
        held('move-held')
        gate.resolve()
        siblingGate.resolve()
        await flushPromises()
        if (!moveIsPending()) await pending
        capture('move-settled')
        oldSibling.resolve()
        await earlier
        await flushPromises()
        capture('retired-include-response')
        return
      }
      if (upstreamInclude) {
        let pending: Promise<void> | undefined
        let selected: Request | undefined
        if (upstreamDuringMove) {
          siblingGate = createDeferred<void>()
          allGates.push(siblingGate)
          pending = move()
          capture('move-returned')
          await flushPromises()
          const selectedKey = siblingKey(ordered[requested.offset]!)
          selected = requests.find(
            (request) =>
              request.gate === siblingGate &&
              request.keys.includes(selectedKey) &&
              !request.signal?.aborted &&
              request.response === undefined,
          )
          if (selected) observe('reach', 'move-held')
          capture('move-held')
        }
        const id = ordered[2]!
        parentSync.begin()
        parentSync.write({
          type: 'update',
          value: { id, childKey: upstreamKey, siblingKey: siblingKey(id) },
        })
        await parentSync.commit()
        await flushPromises()
        const hidden = requests.find(
          (request) =>
            request.gate === gate && request.keys.includes(upstreamKey),
        )
        if (failedUpstream) {
          gate.reject(failure)
          await flushPromises()
          if (
            hidden?.response === 'failure' &&
            page.health.error?.errors.some(({ cause }) => cause === failure)
          )
            observe('reach', 'irrelevant-upstream-failure')
          rearm()
        }
        capture('before-move')
        observe('covered-move', null)
        pending ??= move()
        siblingGate?.resolve()
        await flushPromises()
        if (failedUpstream)
          observe(
            'unrelated upstream retry',
            requests.some(
              (request) =>
                request.gate === gate && request.keys.includes(upstreamKey),
            ),
          )
        if (
          hidden &&
          !hidden.signal?.aborted &&
          hidden.response === undefined
        ) {
          if (selected?.response === 'success')
            observe('reach', 'upstream-demand-admitted-during-move')
          if (!upstreamDuringMove)
            observe('reach', 'irrelevant-upstream-demand')
        }
        capture('move-settled')
        gate.resolve()
        await pending
        await flushPromises()
        capture('retired-include-response')
        return
      }
      if (history.action === 'move-after-cached-shrink') {
        const acquisitions = requests.length
        const shrink = page.utils.setWindow({ offset: 0, limit: history.width })
        const shrunk = await Promise.race([
          Promise.resolve(shrink).then(
            () => true,
            () => false,
          ),
          flushPromises().then(() => false),
        ])
        if (shrunk && requests.length === acquisitions)
          observe('reach', participantState(history))
        capture('cached-shrink')
        if (!shrunk) return
      }
      let existing: (typeof requests)[number] | undefined
      let superseded: Promise<void> | undefined
      if (changesCorrelation(history)) {
        // An ordinary source update starts demand ahead of the window move.
        // The overlapping window keeps the key. The disjoint window retires it.
        parentSync.begin()
        for (const id of ordered.slice(0, 2))
          parentSync.write({
            type: 'update',
            value: { id, childKey: ordered[2]!, siblingKey: siblingKey(id) },
          })
        await parentSync.commit()
        await flushPromises()
        capture('before-move')
        existing = requests.find(
          (request) =>
            request.gate === gate &&
            !request.signal?.aborted &&
            request.keys.length === 1 &&
            request.keys[0] === ordered[2],
        )
      }
      if (history.action === 'fail-progressive-include') {
        const escaped = await observeEscapedRejection(failure, async () => {
          gate.reject(failure)
          await flushPromises()
        })
        if (existing?.response === 'failure')
          observe('reach', participantState(history))
        observe('progressive-include-error', {
          escaped,
          reported:
            page.health.error?.errors.some(({ cause }) => cause === failure) ??
            false,
        })
        capture('progressive-include-failed')
        return
      }
      if (supersedesWindow(history)) {
        // The first caller is already waiting on an include participant.
        // Its successor replaces that participant in the same lazy plan.
        const earlier =
          history.action === 'supersede-retained-demand'
            ? { offset: 0, limit: 2 * history.width }
            : { offset: history.width, limit: history.width }
        supersededOperation = 'pending'
        superseded = Promise.resolve(page.utils.setWindow(earlier)).then(
          () => {
            supersededOperation = 'resolved'
            capture('superseded-window-receipt')
          },
          () => {
            supersededOperation = 'rejected'
            capture('superseded-window-receipt')
          },
        )
        await flushPromises()
        const keys = ordered.slice(history.width, 2 * history.width)
        existing = requests.find(
          (request) =>
            request.gate === gate &&
            request.keys.length === keys.length &&
            keys.every((key) => request.keys.includes(key)) &&
            request.response === undefined &&
            !request.signal?.aborted,
        )
        capture('superseded-window-held')
      }
      const retiredGate =
        history.action === 'retire-demand' ||
        history.action === 'supersede-demand'
          ? gate
          : undefined
      if (retiredGate) rearm()
      if (history.siblings) {
        siblingGate = createDeferred<void>()
        allGates.push(siblingGate)
      }
      const pending = move()
      capture('move-returned')
      await flushPromises()
      const reused = reusedDemandState(history)
      if (
        reused &&
        existing &&
        existing.response === undefined &&
        !existing.signal?.aborted &&
        !provider.collection.has(100 + ordered[2]!) &&
        requests.filter(
          (request) => request.gate === gate && !request.signal?.aborted,
        ).length === 1
      )
        observe('reach', reused)
      if (
        history.action === 'supersede-retained-demand' &&
        existing &&
        !existing.signal?.aborted &&
        existing.response === undefined &&
        requests.filter(
          (request) => request.gate === gate && !request.signal?.aborted,
        ).length === 1
      ) {
        observe('reach', participantState(history))
      }
      held('move-held')
      let last = gate
      if (siblingGate && history.siblings) {
        const primaryFirst = history.siblings.first === 'primary'
        const first = primaryFirst ? gate : siblingGate
        last = primaryFirst ? siblingGate : gate
        const destination = ordered.slice(
          requested.offset,
          requested.offset + requested.limit,
        )
        const primaryKeys = new Set(destination)
        const otherKeys = new Set(destination.map(siblingKey))
        const requestFor = (receiptGate: typeof gate, keys: Set<number>) =>
          requests.find(
            (request) =>
              request.gate === receiptGate &&
              request.keys.length === keys.size &&
              request.keys.every((key) => keys.has(key)) &&
              !request.signal?.aborted,
          )
        const primaryRequest = requestFor(gate, primaryKeys)
        const siblingRequest = requestFor(siblingGate, otherKeys)
        observe('first-include-release', history.siblings.first)
        if (history.siblings.firstFails) first.reject(failure)
        else first.resolve()
        await flushPromises()
        const firstSource = primaryFirst
          ? provider.collection
          : siblingProvider.collection
        const lastSource = primaryFirst
          ? siblingProvider.collection
          : provider.collection
        const remaining = primaryFirst ? siblingRequest : primaryRequest
        const answered = primaryFirst ? primaryRequest : siblingRequest
        const firstApplied = [
          ...(primaryFirst ? primaryKeys : otherKeys),
        ].every((key) => firstSource.has(100 + key))
        if (
          answered &&
          remaining &&
          remaining.response === undefined &&
          !remaining.signal?.aborted &&
          (history.siblings.firstFails
            ? answered.response === 'failure'
            : firstApplied) &&
          [...(primaryFirst ? otherKeys : primaryKeys)].every(
            (key) => !lastSource.has(100 + key),
          )
        ) {
          observe('reach', participantState(history))
        }
        capture('first-include-settled')
      }
      if (
        (history.action === 'fail-window' && !history.siblings?.firstFails) ||
        retriesWindow(history) ||
        history.action === 'reject-reused-demand'
      )
        last.reject(failure)
      else last.resolve()
      if (retiredGate) {
        // Observe completion before releasing the obsolete transport. An
        // implementation that waits on it still yields a useful comparison.
        await flushPromises()
        if (existing?.signal?.aborted && existing.response === undefined)
          observe('reach', participantState(history))
        capture('move-settled')
        if (history.obsolete === 'failure') retiredGate.reject(obsoleteFailure)
        else retiredGate.resolve()
        await flushPromises()
        if (!moveIsPending()) await pending
        if (supersededOperation !== 'pending') await superseded
        capture('retired-include-response')
        return
      }
      await flushPromises()
      if (!moveIsPending()) await pending
      capture('move-settled')
      if (retriesWindow(history)) {
        const key = ordered[requested.offset]!
        if (
          requests.some(
            (request) =>
              request.gate === gate &&
              request.response === 'failure' &&
              request.keys.length === 1 &&
              request.keys[0] === key,
          )
        )
          observe('reach', 'retry-failed-window')
        if (history.action === 'retry-after-include-replay') {
          const hadError = page.health.error?.errors.some(
            ({ cause }) => cause === failure,
          )
          const truncate = provider.truncate
          if (!truncate)
            throw new Error('This provider cannot author a truncate')
          rearm()
          await truncate()
          gate.resolve()
          await flushPromises()
          if (hadError && provider.collection.has(100 + key))
            observe('reach', 'retry-after-include-replay')
          observe('replay-covered request error', page.health.error !== null)
          observe('covered-move', null)
        }
        rearm()
        operation = 'pending'
        const retry = move('retry-receipt')
        await flushPromises()
        if (
          requests.some(
            (request) =>
              request.gate === gate &&
              request.keys.length === 1 &&
              request.keys[0] === key &&
              request.response === undefined &&
              !request.signal?.aborted,
          ) &&
          !provider.collection.has(100 + key)
        )
          observe('reach', 'retry-held')
        if (history.action === 'retry-failed-window') capture('retry-held')
        else capture('retry-settled')
        gate.resolve()
        await flushPromises()
        if (!moveIsPending()) await retry
        capture('retry-settled')
      }
      return
    }

    const truncate = provider.truncate
    if (!truncate) throw new Error('This provider cannot author a truncate')
    version = history.version
    rearm()
    await truncate()
    await flushPromises()
    const waiting = move()
    held('replay-held')
    gate.reject(failure)
    await flushPromises()
    if (!moveIsPending()) await waiting
    capture('replay-failed')
    if (moveIsPending()) return

    version++
    const obsolete = rearm()
    await truncate()
    await flushPromises()
    version++
    rearm()
    await truncate()
    await flushPromises()
    held('successor-held')
    if (
      requests.some(
        (request) => request.gate === obsolete && request.signal?.aborted,
      )
    ) {
      observe('reach', 'obsolete-response')
    }
    if (history.obsolete === 'failure') obsolete.reject(obsoleteFailure)
    else obsolete.resolve()
    await flushPromises()
    capture('obsolete-response')

    gate.resolve()
    await flushPromises()
    // This is the recovery checkpoint. No extra window move or rescue
    // truncate can make stranded publication appear successful.
    observe('reach', 'quiet-recovery')
    capture('quiet-recovery')
  } finally {
    recording = false
    for (const pending of allGates) pending.resolve()
    for (const subscription of deliverySubscriptions) subscription.unsubscribe()
    downstreamSubscription.unsubscribe()
    rootSubscription.unsubscribe()
    await downstream.cleanup()
    await page.cleanup()
    if (siblingProvider !== provider) await siblingProvider.cleanup()
    await provider.cleanup()
    await parents.cleanup()
    await flushPromises()
  }
}

function compare(
  history: History,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof model>,
): Verdict {
  const law = 'complete ordered include publication'
  const reused = reusedDemandState(history)
  const requiredState =
    participantState(history) ??
    reused ??
    (history.action === 'move-past-upstream-demand'
      ? 'irrelevant-upstream-demand'
      : undefined) ??
    (retriesWindow(history) ? history.action : undefined)
  if (
    requiredState &&
    !trace.some(
      ({ checkpoint, value }) =>
        checkpoint === 'reach' && value === requiredState,
    )
  )
    return violation(
      'move-held',
      `missing acquisition premise: ${requiredState}`,
      law,
    )
  const equal = (actual: Array<PublicRow>, rows: Array<PublicRow>) =>
    JSON.stringify(
      actual.map(({ id, children, siblings }) => ({ id, children, siblings })),
    ) === JSON.stringify(rows)
  const initialCut = trace.find(({ checkpoint }) => checkpoint === 'preload')
  const initial = (initialCut?.value as Snapshot | undefined)?.page ?? []
  const originalFacades = new Map(initial.map(({ id, facade }) => [id, facade]))
  const beforeMoveCut = trace.find(
    ({ checkpoint }) => checkpoint === 'before-move',
  )
  const beforeMoveRows = (beforeMoveCut?.value as Snapshot | undefined)?.page
  // The overlap retains the same correlation key even when the first parent
  // leaves. Both result rows must continue to share the pre-move handle.
  const retainsReusedFacade = (rows: Array<PublicRow>) =>
    !reused ||
    history.form !== 'facade' ||
    (beforeMoveRows?.[0]?.facade !== undefined &&
      rows.every(({ facade }) => facade === beforeMoveRows[0]!.facade))
  const acceptsMove =
    movesWindow(history) && history.action !== 'reject-reused-demand'
  const finalWindow = acceptsMove ? expected.moved : expected.beforeMoveWindow
  const maintainsFacades = (rows: Array<PublicRow>) =>
    history.form !== 'facade' ||
    rows.every(
      ({ id, facade }) =>
        facade !== undefined &&
        (changesCorrelation(history) ||
          !originalFacades.has(id) ||
          originalFacades.get(id) === facade),
    )
  // The eager roots can publish fully composed empty includes while loading.
  // Preload readiness is owed only once the initially reachable work settles.
  const initialWithoutChildren = expected.initial.map(({ id }) => ({
    id,
    children: [],
    siblings: history.siblings ? [] : undefined,
  }))
  const isInitial = (rows: Array<PublicRow>) =>
    rows.length === 0 || equal(rows, initialWithoutChildren)
  // Initial collection reads may expose available rows before readiness.
  // The two include plans can apply in either order at startup.
  const isPartialPreload = (rows: Array<PublicRow>) =>
    isInitial(rows) ||
    (history.siblings &&
      (equal(
        rows,
        expected.initial.map((row) => ({ ...row, siblings: [] })),
      ) ||
        equal(
          rows,
          expected.initial.map((row) => ({ ...row, children: [] })),
        )))
  let phase: 'initial' | 'held' | 'settled' = 'initial'
  let releasedFirstInclude = false
  const lastCut =
    history.action === 'replace-replay'
      ? 'quiet-recovery'
      : history.action === 'fail-progressive-include'
        ? 'progressive-include-failed'
        : 'move-settled'
  const seen = new Set<string>()
  const preloadReceipts = new Set<string>()
  const delivered = new Map<string, Map<string | number, DeliveryRow>>()
  const sameDeliveryRow = (
    left: DeliveryRow | undefined,
    right: DeliveryRow | undefined,
  ) => JSON.stringify(left) === JSON.stringify(right)
  const publishedReplacement = new Set<ObservedPublication['view']>()
  for (const { checkpoint, value } of trace) {
    seen.add(checkpoint)
    if (checkpoint === 'reach') continue
    if (checkpoint === 'unrelated upstream retry') {
      if (value !== false)
        return violation(
          checkpoint,
          'a covered window retried a failed route outside that window',
          'window work follows its selected demand',
        )
      continue
    }
    if (checkpoint === 'replay-covered request error') {
      if (value !== false)
        return violation(
          checkpoint,
          'the replay covered the keys but left their request error open',
          'replay settlement decides its own request errors',
        )
      continue
    }
    if (checkpoint === 'covered-move') {
      phase = 'settled'
      continue
    }
    if (checkpoint === 'first-include-release') {
      releasedFirstInclude = true
      continue
    }
    if (checkpoint === 'preload-rejected')
      return violation(
        checkpoint,
        `${String(value)} preload rejected a successful acquisition history`,
        law,
      )
    if (checkpoint === 'progressive-include-error') {
      const { escaped, reported } = value as {
        escaped: boolean
        reported: boolean
      }
      if (!reported || escaped)
        return violation(
          checkpoint,
          'a progressive include failure must report its Error in query health without an unhandled rejection',
          law,
          { actual: value, expected: { escaped: false, reported: true } },
        )
      continue
    }
    if (checkpoint === 'preload-receipt') {
      const { view, rows } = value as ObservedPublication
      if (!equal(rows, expected.initial))
        return violation(
          checkpoint,
          `${view} preload settled before its full graph was visible`,
          law,
          { actual: rows, expected: expected.initial },
        )
      preloadReceipts.add(view)
      continue
    }
    if (checkpoint === 'delivery' || checkpoint === 'delivery-at-cut') {
      const { receiver, rows, changes } = value as Delivery
      if (checkpoint === 'delivery' && !changes) {
        delivered.set(receiver, new Map(rows))
        continue
      }
      const prior = delivered.get(receiver)!
      for (const { type, key, value: next, previousValue } of changes ?? []) {
        const before = prior.get(key)
        if (
          (type === 'insert' ? before !== undefined : before === undefined) ||
          (type === 'update' && !sameDeliveryRow(before, previousValue)) ||
          (type === 'delete' && !sameDeliveryRow(before, next))
        )
          return violation(
            checkpoint,
            `${receiver} delivered an inconsistent ${type} payload for ${key}`,
            law,
            { actual: { next, previousValue }, expected: before },
          )
        if (type === 'delete') prior.delete(key)
        else prior.set(key, next)
      }
      if (
        prior.size !== rows.length ||
        rows.some(([key, row]) => !sameDeliveryRow(prior.get(key), row))
      )
        return violation(
          checkpoint,
          `${receiver} subscriber fold differs from its installed rows`,
          law,
          { actual: [...prior], expected: rows },
        )
      continue
    }
    if (checkpoint === 'publication') {
      const { view, rows } = value as ObservedPublication
      const replacement =
        phase === 'settled' &&
        equal(rows, expected.retryRows ?? expected.settled)
      if (replacement && view === 'root' && publishedReplacement.has(view))
        return violation(
          checkpoint,
          'root published the replacement twice',
          law,
        )
      if (replacement) publishedReplacement.add(view)
      if (publishedReplacement.has(view) && !replacement)
        return violation(
          checkpoint,
          `${view} went back to its earlier graph after publishing the replacement`,
          law,
        )
      // On settlement one graph can notify before another. It may show
      // either complete graph, but no callback may show a mixture.
      if (
        !(
          (phase === 'initial' && isPartialPreload(rows)) ||
          equal(rows, expected.initial) ||
          ((changesCorrelation(history) ||
            history.action === 'move-after-cached-shrink') &&
            equal(rows, expected.beforeMove)) ||
          replacement
        ) ||
        !maintainsFacades(rows)
      )
        return violation(
          'publication',
          `${view} observed an incomplete graph ${
            phase === 'held' && releasedFirstInclude
              ? 'after the first include response'
              : `in ${phase}`
          }`,
          law,
          { actual: rows, expected },
        )
      continue
    }
    const actual = value as Snapshot
    if (
      checkpoint === 'retry-held' ||
      checkpoint === 'retry-receipt' ||
      checkpoint === 'retry-settled'
    ) {
      const heldRetry = checkpoint === 'retry-held'
      const rows = heldRetry ? expected.initial : expected.retryRows!
      const window = heldRetry ? expected.original : expected.moved
      if (
        !equal(actual.page, rows) ||
        (checkpoint !== 'retry-receipt' && !equal(actual.downstream, rows)) ||
        actual.window?.offset !== window.offset ||
        actual.window.limit !== window.limit ||
        actual.operation !== (heldRetry ? 'pending' : 'resolved')
      )
        return violation(
          checkpoint,
          'retry of the same window differs from its authored receipt',
          law,
          { actual, expected: { rows, window } },
        )
      if (heldRetry) {
        if (
          !trace.some(
            (entry) =>
              entry.checkpoint === 'reach' && entry.value === 'retry-held',
          )
        )
          return violation(
            checkpoint,
            'retry did not reacquire the failed include',
            law,
          )
        phase = 'settled'
      }
      continue
    }
    if (
      checkpoint === 'move-receipt' ||
      checkpoint === 'superseded-window-receipt'
    ) {
      const receivedWindow = finalWindow
      const receivedRows = movesWindow(history)
        ? expected.settled
        : expected.initial
      if (
        !equal(actual.page, receivedRows) ||
        !retainsReusedFacade(actual.page) ||
        actual.window?.offset !== receivedWindow.offset ||
        actual.window.limit !== receivedWindow.limit ||
        (checkpoint === 'superseded-window-receipt'
          ? actual.supersededOperation !== 'resolved'
          : actual.operation !== (acceptsMove ? 'resolved' : 'own-error'))
      )
        return violation(
          checkpoint,
          'window receipt differs from the public window',
          law,
          { actual, expected: { window: receivedWindow, rows: receivedRows } },
        )
      continue
    }
    const finished =
      checkpoint === lastCut || checkpoint === 'retired-include-response'
    const beforeMove =
      checkpoint === 'before-move' ||
      checkpoint === 'move-returned' ||
      checkpoint === 'move-held' ||
      checkpoint === 'cached-shrink'
    const owedRows = finished
      ? expected.settled
      : beforeMove
        ? expected.beforeMove
        : expected.initial
    const matches = (rows: Array<PublicRow>) =>
      checkpoint === 'initial-held' ? isInitial(rows) : equal(rows, owedRows)
    const expectedWindow =
      finished && movesWindow(history)
        ? finalWindow
        : beforeMove
          ? expected.beforeMoveWindow
          : expected.original
    if (
      !matches(actual.page) ||
      !matches(actual.downstream) ||
      !maintainsFacades(actual.page) ||
      !maintainsFacades(actual.downstream) ||
      ((beforeMove || finished) &&
        (!retainsReusedFacade(actual.page) ||
          !retainsReusedFacade(actual.downstream))) ||
      actual.window?.offset !== expectedWindow.offset ||
      actual.window.limit !== expectedWindow.limit ||
      actual.readiness !== (checkpoint !== 'initial-held')
    )
      return violation(
        checkpoint,
        'public graph or window differs from the complete model',
        law,
        { actual, expected: { rows: owedRows, window: expectedWindow } },
      )
    if (
      history.action === 'supersede-after-sibling-failure' &&
      checkpoint === 'retired-include-response' &&
      actual.supersededOperation !== 'own-error'
    )
      return violation(checkpoint, 'superseded failure lost its own Error', law)
    if (
      supersedesWindow(history) &&
      actual.supersededOperation !== (finished ? 'resolved' : 'pending') &&
      (finished ||
        checkpoint === 'superseded-window-held' ||
        checkpoint === 'move-held')
    )
      return violation(
        checkpoint,
        'the superseded window did not wait for the winning window and settle independently of its obsolete response',
        law,
      )
    if (
      (checkpoint === 'move-returned' ||
        checkpoint === 'move-held' ||
        checkpoint === 'first-include-settled' ||
        checkpoint === 'replay-held') &&
      actual.operation !== 'pending' &&
      !(
        checkpoint === 'first-include-settled' &&
        history.siblings?.firstFails &&
        actual.operation === 'own-error'
      )
    )
      return violation(
        checkpoint,
        'window settled before required include work',
        law,
      )
    if (
      actual.obsoleteError ||
      (checkpoint === 'quiet-recovery' && actual.requestError)
    )
      return violation(
        checkpoint,
        'an obsolete request error remains visible',
        law,
      )
    if (
      (finished && checkpoint !== 'progressive-include-failed') ||
      checkpoint === 'replay-failed'
    ) {
      const outcome = acceptsMove ? 'resolved' : 'own-error'
      if (actual.operation !== outcome)
        return violation(
          checkpoint,
          'window settled with the wrong outcome or Error identity',
          law,
          { actual: actual.operation, expected: outcome },
        )
    }
    if (checkpoint === 'preload') phase = 'held'
    if (
      (checkpoint ===
        (history.siblings &&
        history.action !== 'supersede-after-sibling-failure'
          ? 'first-include-settled'
          : 'move-held') &&
        acceptsMove) ||
      checkpoint === 'obsolete-response'
    )
      phase = 'settled'
  }
  if (!seen.has(lastCut))
    return violation(lastCut, 'missing final comparison', law)
  if (
    history.action !== 'fail-progressive-include' &&
    !seen.has('move-receipt')
  )
    return violation('move-receipt', 'missing window receipt comparison', law)
  if (preloadReceipts.size !== 2)
    return violation(
      'preload-receipt',
      'missing a receiver preload comparison',
      law,
    )
  if (
    retriesWindow(history) &&
    ((history.action === 'retry-failed-window' && !seen.has('retry-held')) ||
      !seen.has('retry-receipt') ||
      !seen.has('retry-settled'))
  )
    return violation('retry-settled', 'missing retry comparisons', law)
  const owedEvents: Array<ObservedPublication['view']> =
    history.action === 'fail-window' ||
    history.action === 'reject-reused-demand' ||
    history.action === 'fail-progressive-include'
      ? []
      : history.action === 'replace-replay' && history.form === 'facade'
        ? ['facade']
        : ['root', 'downstream']
  if (owedEvents.some((view) => !publishedReplacement.has(view)))
    return violation(lastCut, 'a subscriber missed the graph replacement', law)
  return pass
}

type Receiver = {
  id: string
  owns: ReadonlyArray<string>
  provider: IncludePublicationProvider
  db: Db
}

export function registerOrderedIncludePublication({
  id,
  owns,
  provider,
  canTruncate,
  db,
}: Receiver & {
  canTruncate: boolean
}) {
  const actions = canTruncate
    ? (['change-window', 'fail-window', 'replace-replay'] as const)
    : (['change-window', 'fail-window'] as const)
  const forms = ['array', 'singleton', 'facade'] as const
  const histories = forms.flatMap((form) =>
    actions.flatMap((action) =>
      [1, 2, 3].flatMap((width) =>
        [...new Set([1, width])].flatMap((shift) =>
          [false, true].flatMap((descending) =>
            (action === 'replace-replay'
              ? (['success', 'failure'] as const)
              : (['success'] as const)
            ).map((obsolete): History => ({
              action,
              form,
              width,
              shift,
              descending,
              obsolete,
              version: width,
            })),
          ),
        ),
      ),
    ),
  )
  const label = ({
    action,
    form,
    width,
    shift,
    descending,
    obsolete,
  }: History) =>
    [action, form, width, shift, descending ? 'desc' : 'asc', obsolete].join(
      ' ',
    )
  const states = [
    'initial-held',
    'move-held',
    'reused-demand',
    'reused-demand-rejection',
    'retry-failed-window',
    'retry-held',
    'irrelevant-upstream-demand',
    'irrelevant-upstream-failure',
    ...(canTruncate
      ? [
          'replay-held',
          'successor-held',
          'obsolete-response',
          'quiet-recovery',
          'retry-after-include-replay',
        ]
      : []),
  ]
  const dimensions = {
    form: fc.constantFrom(...forms),
    descending: fc.boolean(),
    version: fc.integer({ min: 1, max: 3 }),
    obsolete: fc.constantFrom('success' as const, 'failure' as const),
  }
  oracleProperty({
    id,
    owns,
    law: {
      statement:
        'Ordered preload, moves and successor replays preserve complete parent and include publication.',
      authority:
        'Live-query ARCHITECTURE.md, Atomic window publication, Coherent publication, Replay participants and failure, and laws 6–10.',
      limits:
        'Eager numeric parent prefixes and one on-demand include level, with a downstream live query. The Query receiver supplies its actual provider settlement for moves.',
    },
    histories: {
      arbitrary: fc.oneof(
        fc.record({
          ...dimensions,
          action: fc.constantFrom(...actions),
          width: fc.integer({ min: 1, max: 3 }),
          shift: fc.integer({ min: 1, max: 3 }),
        }),
        fc.record({
          ...dimensions,
          action: fc.constantFrom(
            'reuse-demand' as const,
            'reject-reused-demand' as const,
          ),
          width: fc.constant(2 as number),
          shift: fc.constant(1 as number),
        }),
        fc.record({
          ...dimensions,
          action: fc.constantFrom(
            'retry-failed-window' as const,
            'move-past-upstream-demand' as const,
            'move-past-failed-upstream-demand' as const,
            ...(canTruncate ? ['retry-after-include-replay' as const] : []),
          ),
          width: fc.constant(1 as number),
          shift: fc.constant(1 as number),
        }),
      ),
      runs: canTruncate ? 120 : 60,
      fixedSeeds: [2326],
      fixed: histories.map((history) => ({ name: label(history), history })),
      states,
      constructed: states
        .filter((state) => state !== 'retry-held')
        .map((state) => ({
          name: state,
          enters:
            state === 'retry-failed-window'
              ? ['retry-failed-window', 'retry-held']
              : [state],
          build: (generated: History): History => {
            const shift = Math.min(generated.shift, 3)
            if (state === 'initial-held' || state === 'move-held')
              return { ...generated, shift, action: 'change-window' }
            if (state === 'reused-demand')
              return {
                ...generated,
                action: 'reuse-demand',
                width: 2,
                shift: 1,
              }
            if (state === 'reused-demand-rejection')
              return {
                ...generated,
                action: 'reject-reused-demand',
                width: 2,
                shift: 1,
              }
            if (state === 'retry-failed-window')
              return {
                ...generated,
                action: 'retry-failed-window',
                width: 1,
                shift: 1,
              }
            if (state === 'retry-after-include-replay')
              return {
                ...generated,
                action: 'retry-after-include-replay',
                width: 1,
                shift: 1,
              }
            if (
              state === 'irrelevant-upstream-demand' ||
              state === 'irrelevant-upstream-failure'
            )
              return {
                ...generated,
                action:
                  state === 'irrelevant-upstream-failure'
                    ? 'move-past-failed-upstream-demand'
                    : 'move-past-upstream-demand',
                width: 1,
                shift: 1,
              }
            return { ...generated, shift, action: 'replace-replay' }
          },
        })),
    },
    label,
    resolve: (history) => history,
    model,
    driver: (history, observe) => drive(history, observe, provider, db),
    check: compare,
    calibrations: [
      {
        name: 'an established root subscriber receives a wrong row',
        law: 'complete ordered include publication',
        difference: 'root subscriber fold differs',
        history: { fixed: 'change-window array 1 1 asc success' },
        corrupt: (trace) =>
          trace.map((row) => {
            if (row.checkpoint !== 'delivery') return row
            const delivery = row.value as Delivery
            if (delivery.receiver !== 'root') return row
            return {
              ...row,
              value: {
                ...delivery,
                changes: delivery.changes?.map((change) =>
                  change.type === 'insert'
                    ? {
                        ...change,
                        value: { id: change.value.id, children: [] },
                      }
                    : change,
                ),
              },
            }
          }),
      },
      {
        name: 'an established root subscriber misses its replacement',
        law: 'complete ordered include publication',
        difference: 'root subscriber fold differs',
        history: { fixed: 'change-window array 1 1 asc success' },
        corrupt: (trace) =>
          trace.filter(
            ({ checkpoint, value }) =>
              checkpoint !== 'delivery' ||
              (value as Delivery).receiver !== 'root' ||
              !(value as Delivery).changes,
          ),
      },
      {
        name: 'root notifies twice for one window replacement',
        law: 'complete ordered include publication',
        difference: 'root published the replacement twice',
        history: { fixed: 'change-window array 1 1 asc success' },
        corrupt: (trace) => {
          const lastRoot = [...trace]
            .reverse()
            .find(
              ({ checkpoint, value }) =>
                checkpoint === 'publication' &&
                (value as ObservedPublication).view === 'root',
            )
          return trace.flatMap((row) => (row === lastRoot ? [row, row] : [row]))
        },
      },
      {
        name: 'a downstream callback sees an incomplete replacement',
        law: 'complete ordered include publication',
        difference: 'downstream observed an incomplete graph',
        history: { fixed: 'change-window array 1 1 asc success' },
        corrupt: (trace) => {
          const last = [...trace]
            .reverse()
            .find(
              ({ checkpoint, value }) =>
                checkpoint === 'publication' &&
                (value as ObservedPublication).view === 'downstream',
            )
          if (last === undefined) return undefined
          return trace.map((row) =>
            row === last
              ? {
                  ...row,
                  value: {
                    view: 'downstream',
                    rows: (row.value as ObservedPublication).rows.map(
                      (parent) => ({
                        ...parent,
                        children: [],
                      }),
                    ),
                  },
                }
              : row,
          )
        },
      },
      ...(canTruncate
        ? [
            {
              name: 'an active facade subscriber misses its replacement',
              law: 'complete ordered include publication',
              difference: 'subscriber fold differs',
              history: { fixed: 'replace-replay facade 1 1 asc success' },
              corrupt: (trace: ReadonlyArray<Observation>) =>
                trace.filter(
                  ({ checkpoint, value }) =>
                    checkpoint !== 'delivery' ||
                    !(value as Delivery).receiver.startsWith('facade ') ||
                    !(value as Delivery).changes,
                ),
            },
            {
              name: 'quiet recovery replaces the facade for a bucket that stayed active',
              law: 'complete ordered include publication',
              difference: 'public graph or window differs',
              history: { fixed: 'replace-replay facade 1 1 asc success' },
              corrupt: (trace: ReadonlyArray<Observation>) =>
                trace.map((row) => {
                  if (row.checkpoint !== 'quiet-recovery') return row
                  const snapshot = row.value as Snapshot
                  return {
                    ...row,
                    value: {
                      ...snapshot,
                      page: snapshot.page.map((parent) => ({
                        ...parent,
                        facade: -1,
                      })),
                    },
                  }
                }),
            },
          ]
        : []),
    ],
  })
}

// The window owes both plans while they are current. A completed first plan
// gives no authority to publish, even if it and the pending plan share a
// source. A retired correlation key has the opposite obligation: the move
// completes while its obsolete provider response stays held.
type ParticipantCase =
  | (Pick<SiblingOrder, 'source' | 'first'> & {
      outcome: Outcome | 'early-failure'
    })
  | {
      source: 'retired' | 'superseded'
      outcome: Outcome
    }
  | { source: 'retained' }
  | { source: 'progressive' }
  | { source: 'shrink' }
  | { source: 'superseded-failure'; shared: boolean }
  | { source: 'upstream' }
type ParticipantProgram = {
  form: Form
  descending: boolean
  width: number
  episode: ParticipantCase
}

function participantHistory({
  form,
  descending,
  width,
  episode,
}: ParticipantProgram): History {
  if (episode.source === 'upstream')
    return {
      form,
      descending,
      width: 1,
      shift: 1,
      action: 'admit-upstream-during-move',
      version: 1,
      obsolete: 'success',
      siblings: { source: 'separate', first: 'sibling' },
    }
  if (episode.source === 'superseded-failure') {
    const pageSize = Math.min(width, 2)
    return {
      form,
      descending,
      width: pageSize,
      shift: 2 * pageSize,
      action: 'supersede-after-sibling-failure',
      version: 1,
      obsolete: 'success',
      siblings: {
        source: episode.shared ? 'shared' : 'separate',
        first: 'primary',
      },
    }
  }
  if (episode.source === 'shrink') {
    const pageSize = Math.min(width, 2)
    return {
      form,
      descending,
      width: pageSize,
      shift: pageSize + 1,
      action: 'move-after-cached-shrink',
      version: 1,
      obsolete: 'success',
    }
  }
  if (episode.source === 'progressive') {
    return {
      form,
      descending,
      width: 2,
      shift: 0,
      action: 'fail-progressive-include',
      version: 1,
      obsolete: 'success',
    }
  }
  if (episode.source === 'retained') {
    const pageSize = Math.min(width, 2)
    return {
      form,
      descending,
      width: pageSize,
      shift: pageSize,
      action: 'supersede-retained-demand',
      version: 1,
      obsolete: 'success',
    }
  }
  if (!('first' in episode))
    return {
      form,
      descending,
      width: episode.source === 'retired' ? 2 : Math.min(width, 2),
      shift: episode.source === 'retired' ? 3 : 2 * Math.min(width, 2),
      action:
        episode.source === 'retired' ? 'retire-demand' : 'supersede-demand',
      version: 1,
      obsolete: episode.outcome,
    }
  return {
    form,
    descending,
    width,
    shift: width,
    action: episode.outcome === 'success' ? 'change-window' : 'fail-window',
    version: 1,
    obsolete: 'success',
    siblings: {
      source: episode.source,
      first: episode.first,
      firstFails: episode.outcome === 'early-failure',
    },
  }
}

export function registerOrderedIncludeParticipants({
  id,
  owns,
  provider,
  db,
}: Receiver) {
  const sources = ['shared', 'separate'] as const
  const branches = ['primary', 'sibling'] as const
  const outcomes = ['success', 'failure'] as const
  const splitOutcomes = [...outcomes, 'early-failure'] as const
  const retiredSources = ['retired', 'superseded'] as const
  const episodes: Array<ParticipantCase> = [
    ...sources.flatMap((source) =>
      branches.flatMap((first) =>
        splitOutcomes.map((outcome) => ({ source, first, outcome })),
      ),
    ),
    ...retiredSources.flatMap((source) =>
      outcomes.map((outcome) => ({ source, outcome })),
    ),
    { source: 'retained' },
    { source: 'progressive' },
    { source: 'shrink' },
    { source: 'superseded-failure', shared: true },
    { source: 'superseded-failure', shared: false },
    { source: 'upstream' },
  ]
  const control: ParticipantProgram = {
    form: 'array',
    descending: false,
    width: 2,
    episode: { source: 'shared', first: 'primary', outcome: 'success' },
  }
  const retirement: ParticipantProgram = {
    ...control,
    episode: { source: 'retired', outcome: 'failure' },
  }
  const state = (program: ParticipantProgram) =>
    participantState(participantHistory(program))!
  const basicStates = ['initial-held', 'move-held']
  oracleProperty({
    id,
    owns,
    law: {
      statement:
        'An ordered move holds the prior publication until all required include acquisitions apply. A retired acquisition has no authority over the move. An ordinary post-ready include failure is reported through query health.',
      authority:
        'Live-query ARCHITECTURE.md, Atomic window publication, Coherent publication, and laws 6–10.',
      limits:
        'Two sibling include plans over one or two on-demand Collections, or a single include with a repeated window request or a failing progressive update. One downstream live query.',
    },
    histories: {
      arbitrary: fc.record({
        form: fc.constantFrom(
          'array' as const,
          'singleton' as const,
          'facade' as const,
        ),
        descending: fc.boolean(),
        width: fc.integer({ min: 1, max: 3 }),
        episode: fc.oneof(
          fc.record({
            source: fc.constantFrom(...sources),
            first: fc.constantFrom(...branches),
            outcome: fc.constantFrom(...splitOutcomes),
          }),
          fc.record({
            source: fc.constantFrom(...retiredSources),
            outcome: fc.constantFrom(...outcomes),
          }),
          fc.record({ source: fc.constant('retained' as const) }),
          fc.record({ source: fc.constant('progressive' as const) }),
          fc.record({ source: fc.constant('shrink' as const) }),
          fc.record({
            source: fc.constant('superseded-failure' as const),
            shared: fc.boolean(),
          }),
          fc.record({ source: fc.constant('upstream' as const) }),
        ),
      }),
      runs: 30,
      fixedSeeds: [2326],
      fixed: [control, retirement].map((history) => ({
        name: state(history),
        history,
      })),
      states: [
        ...basicStates,
        ...episodes.map((episode) => state({ ...control, episode })),
      ],
      constructed: episodes.map((episode) => {
        const name = state({ ...control, episode })
        return {
          name,
          enters:
            episode.source === 'progressive'
              ? ['initial-held', name]
              : [...basicStates, name],
          build: (generated: ParticipantProgram) => ({ ...generated, episode }),
        }
      }),
    },
    resolve: participantHistory,
    model,
    driver: (history, observe) => drive(history, observe, provider, db),
    check: compare,
    calibrations: [
      {
        name: 'an ordered move settles after the first include only',
        law: 'complete ordered include publication',
        difference: 'window settled before required include work',
        history: { fixed: state(control) },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === 'first-include-settled'
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as Snapshot),
                    operation: 'resolved',
                  },
                }
              : entry,
          ),
      },
      {
        name: 'an ordered move waits for a retired include',
        law: 'complete ordered include publication',
        difference: 'window settled with the wrong outcome',
        history: { fixed: state(retirement) },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === 'move-settled'
              ? {
                  ...entry,
                  value: { ...(entry.value as Snapshot), operation: 'pending' },
                }
              : entry,
          ),
      },
      {
        name: 'a split delivery never reaches the first applied acquisition',
        law: 'complete ordered include publication',
        difference: 'missing acquisition premise',
        history: { fixed: state(control) },
        corrupt: (trace) =>
          trace.filter(
            ({ checkpoint, value }) =>
              checkpoint !== 'reach' || value !== state(control),
          ),
      },
    ],
  })
}
