import { createCollection } from '../../src/collection/index.js'
import { createDeferred } from '../../src/deferred.js'
import { DuplicateKeySyncError } from '../../src/errors.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import {
  eq,
  include,
  liveQueryCollectionOptions,
} from '../../src/query/index.js'
import { whenSyncAccepted } from '../../src/sync-receipt.js'
import { createTransaction } from '../../src/transactions.js'
import { withOracleCleanup } from '../oracle-cleanup.js'
import type { Collection } from '../../src/collection/index.js'
import type { SyncAppliedReceipt, SyncConfig } from '../../src/types.js'
import type { Observation } from '../oracle-property.js'

type SourceRow = {
  id: number
  group: number
  kind: 'parent' | 'child'
  value: number
}

export type QueuedRootMembership =
  | 'queued insert'
  | 'open snapshot'
  | 'accepted snapshot'
  | 'conflicting snapshot during preparation'

const competingSnapshotCut =
  'independent conflicting snapshot applies during preparation'
const invalidatedGraphCut =
  'open graph loses admission to the independent snapshot'

// Coherent publication classifies a balanced root delta against earlier
// accepted writes. The first offer creates root 4, so the second offer
// updates both roots. An uncommitted snapshot cannot remove either of them.
// The optimistic delete only affects the public view while both offers wait.
// A complete accepted snapshot removes the earlier queued root and supplies
// a new one. It cannot apply while its required facade is also persisting.
// When an independent snapshot accepts during another transaction's
// preparation, it becomes the earlier authoritative state. A still-open
// conflicting insert rejects before making its facade writes visible.
export function modelQueuedRootMembership(
  value: number,
  mode: QueuedRootMembership,
) {
  const pending = { acceptance: 'fulfilled', application: 'pending' }
  const fulfilled = { acceptance: 'fulfilled', application: 'fulfilled' }
  if (mode === 'conflicting snapshot during preparation') {
    const before = { base: [[1, 0]], facadeBase: [[2, 0]] }
    const independent = {
      ...before,
      base: [
        [1, 0],
        [4, value + 40],
      ],
    }
    const rejected = { acceptance: 'duplicate', application: 'duplicate' }
    const installed = ['insert', 4, null, value + 40]
    const removed = ['delete', 4, null, value + 40]
    return {
      [competingSnapshotCut]: {
        before,
        after: independent,
        synchronousApplication: true,
        offeredInsert: [4, 'insert'],
      },
      [invalidatedGraphCut]: {
        view: independent,
        independent: fulfilled,
        graph: rejected,
        rootEvents: [installed],
        facadeEvents: [],
      },
      'independent adapter removes its conflicting row': {
        view: before,
        receipt: fulfilled,
        rootEvents: [installed, removed],
      },
      'next graph publication follows the rejected insert': {
        view: {
          base: [
            [1, 0],
            [4, value + 1],
          ],
          facadeBase: [[2, value + 4]],
        },
        graphReceipts: [rejected, fulfilled],
        rootEvents: [installed, removed, ['insert', 4, null, value + 1]],
        facadeEvents: [[['update', 2, 0, value + 4]]],
      },
    }
  }
  const replacement = mode === 'accepted snapshot'
  const nextId = replacement ? 5 : 4
  const prior = {
    root: replacement ? [[6, 0, []]] : [],
    base: replacement
      ? [
          [1, 0],
          [6, 0],
        ]
      : [[1, 0]],
    originalFacade: [[2, 0]],
    originalFacadeRetained: true,
  }
  const final = {
    root: [
      [1, value + 2, [[2, value + 4]]],
      [nextId, value + 3, [[3, value + 5]]],
    ],
    base: [
      [1, value + 2],
      [nextId, value + 3],
    ],
    originalFacade: [[2, value + 4]],
    originalFacadeRetained: true,
  }
  const first = [[4, 'insert']]
  const second = [
    [1, 'update'],
    [nextId, 'update'],
  ]
  const snapshot = [
    [1, 'update'],
    [4, 'delete'],
    [5, 'insert'],
    [6, 'delete'],
  ]
  const beforeRelease = {
    source: [
      [1, value + 2],
      [nextId, value + 3],
    ],
    view: prior,
    writes: replacement ? [first, snapshot, second] : [first, second],
    lookups: replacement
      ? [
          [1, 4, 6],
          [1, 5],
        ]
      : [[1, 4]],
    receipts: replacement ? [pending, pending, pending] : [pending, pending],
    rootEvents: [],
    facadeEvents: [],
    callbacksAtApplication: [],
    applicationAtCallbacks: { root: [], facade: [] },
  }
  return {
    'queued root insert': {
      source: [[1, 0], [4, value + 1], ...(replacement ? [[6, 0]] : [])],
      view: prior,
      writes: [first],
      lookups: [],
      receipts: [pending],
      rootEvents: [],
      facadeEvents: [],
      callbacksAtApplication: [],
      applicationAtCallbacks: { root: [], facade: [] },
    },
    ...(replacement && {
      'complete root snapshot accepted': {
        ...beforeRelease,
        source: [
          [1, value + 1],
          [5, value + 2],
        ],
        writes: [first, snapshot],
        lookups: [[1, 4, 6]],
        receipts: [pending, pending],
      },
    }),
    'update of queued root': beforeRelease,
    ...(mode === 'open snapshot' && {
      'independent snapshot abort': {
        acceptance: 'abort',
        application: 'abort',
        view: prior,
      },
    }),
    ...(replacement && {
      'root persistence settles before its facade': beforeRelease,
    }),
    'queued roots publish': {
      ...beforeRelease,
      view: final,
      receipts: replacement
        ? [fulfilled, fulfilled, fulfilled]
        : [fulfilled, fulfilled],
      rootEvents: [
        {
          changes: [
            ['insert', 1, null, value + 2],
            ['insert', nextId, null, value + 3],
            ...(replacement ? [['delete', 6, null, 0]] : []),
          ],
          view: final,
        },
      ],
      facadeEvents: [
        {
          changes: [['update', 2, 0, value + 4]],
          view: final,
        },
      ],
      callbacksAtApplication: Array.from(
        { length: replacement ? 3 : 2 },
        () => [1, 1],
      ),
      applicationAtCallbacks: {
        root: [beforeRelease.receipts.map(({ application }) => application)],
        facade: [beforeRelease.receipts.map(({ application }) => application)],
      },
    },
  }
}

function watchReceipt(receipt: SyncAppliedReceipt, onApplied?: () => void) {
  const result = { acceptance: 'pending', application: 'pending' }
  for (const [stage, completion] of [
    ['acceptance', whenSyncAccepted(receipt)],
    ['application', receipt],
  ] as const) {
    void Promise.resolve(completion).then(
      () => {
        result[stage] = 'fulfilled'
        if (stage === 'application') onApplied?.()
      },
      (error: unknown) => {
        result[stage] =
          error instanceof DuplicateKeySyncError
            ? 'duplicate'
            : error instanceof Error && error.name === 'AbortError'
              ? 'abort'
              : 'rejected'
      },
    )
  }
  return result
}

export async function driveQueuedRootMembership(
  value: number,
  mode: QueuedRootMembership,
  observe: (cut: string, value: unknown) => void,
): Promise<void> {
  const parent: SourceRow = { id: 1, group: 1, kind: 'parent', value: 0 }
  const originalChild: SourceRow = { ...parent, id: 2, kind: 'child' }
  const nextChild: SourceRow = { ...originalChild, id: 3, group: 2 }
  const nextParent: SourceRow = { ...parent, id: 4, group: 2 }
  const replacementParent: SourceRow = { ...nextParent, id: 5 }
  const omittedParent: SourceRow = { ...parent, id: 6, group: 3 }
  const replacement = mode === 'accepted snapshot'
  let writer!: Parameters<SyncConfig<SourceRow>['sync']>[0]
  const source = createCollection<SourceRow>({
    getKey: ({ id }) => id,
    sync: {
      rowUpdateMode: 'full',
      sync(params) {
        writer = params
        writer.begin()
        for (const row of [
          parent,
          originalChild,
          nextChild,
          ...(replacement ? [omittedParent] : []),
        ])
          writer.write({ type: 'insert', value: row })
        writer.commit()
        writer.markReady()
      },
    },
  })
  const options = liveQueryCollectionOptions({
    getKey: ({ id }) => id,
    query: (q) =>
      q
        .from({ parent: source })
        .where(({ parent }) => eq(parent.kind, 'parent'))
        .select(({ parent }) => ({
          id: parent.id,
          value: parent.value,
          children: include(
            q
              .from({ child: source })
              .where(({ child }) => eq(child.kind, 'child'))
              .where(({ child }) => eq(child.group, parent.group))
              .select(({ child }) => ({ id: child.id, value: child.value })),
          ),
        })),
  })
  const receipts: Array<ReturnType<typeof watchReceipt>> = []
  const writes: Array<Array<readonly [string | number, string]>> = []
  let configured = false
  let forwardSnapshot = false
  let onRootApplied: (() => void) | undefined
  let beginSnapshot!: () => void
  let abortSnapshot!: () => SyncAppliedReceipt
  let publishCompetingSnapshot!: () => {
    receipt: SyncAppliedReceipt
    offeredInsert: readonly [string | number, string] | undefined
  }
  let removeCompetingRow!: () => SyncAppliedReceipt
  const live = createCollection({
    ...options,
    sync: {
      ...options.sync,
      sync(params) {
        beginSnapshot = () => params.begin({ snapshot: true })
        abortSnapshot = () => params.commit(AbortSignal.abort())
        let batch: (typeof writes)[number] = []
        publishCompetingSnapshot = () => {
          const base = params.collection.base
          params.begin({ snapshot: true })
          for (const row of base.values())
            params.write({ type: 'insert', value: row })
          params.write({
            type: 'insert',
            value: {
              id: nextParent.id,
              value: value + 40,
              children: base.get(parent.id)!.children,
            },
          })
          const offeredInsert = batch.find(([key]) => key === nextParent.id)
          return { receipt: params.commit(), offeredInsert }
        }
        removeCompetingRow = () => {
          params.begin()
          params.write({ type: 'delete', key: nextParent.id })
          return params.commit()
        }
        return options.sync.sync({
          ...params,
          begin(input) {
            params.begin(forwardSnapshot ? { ...input, snapshot: true } : input)
          },
          write(change) {
            if (configured)
              batch.push([
                'value' in change ? change.value.id : change.key,
                change.type,
              ])
            // This complete canonical replacement names every current root
            // as an insert. Omitted old roots leave through the snapshot.
            if (!forwardSnapshot) params.write(change)
            else if (change.type !== 'delete')
              params.write({ ...change, type: 'insert' })
          },
          commit(signal) {
            const receipt = params.commit(signal)
            if (configured) {
              writes.push(
                batch.sort(([left], [right]) => Number(left) - Number(right)),
              )
              batch = []
              receipts.push(watchReceipt(receipt, onRootApplied))
            }
            return receipt
          },
        })
      },
    },
  })
  const gate = createDeferred<void>()
  const facadeGate = createDeferred<void>()
  const lookup = live._state.createSyncedKeyLookup.bind(live._state)
  const lookups: Array<Array<number>> = []
  live._state.createSyncedKeyLookup = () => {
    const hasKey = lookup()
    lookups.push([1, 4, 5, 6].filter(hasKey))
    return hasKey
  }
  let settlement: Promise<unknown> | undefined
  let facadeSettlement: Promise<unknown> | undefined
  let stop: (() => void) | undefined
  return withOracleCleanup(async () => {
    await live.preload()
    const facade: Collection<Pick<SourceRow, 'id' | 'value'>> =
      live.get(1)!.children
    const byId = (a: { id: number }, b: { id: number }) => a.id - b.id
    const idsAndValues = (rows: Iterable<{ id: number; value: number }>) =>
      [...rows].sort(byId).map(({ id, value }) => [id, value])
    const view = () => ({
      root: [...live.values()]
        .sort(byId)
        .map(({ id, value, children }) => [
          id,
          value,
          idsAndValues(children.values()),
        ]),
      base: idsAndValues(live.base.values()),
      originalFacade: idsAndValues(facade.values()),
      originalFacadeRetained: live.base.get(1)?.children === facade,
    })
    type ObservedChange = {
      type: string
      key: string | number
      previousValue?: { value: number }
      value: { value: number }
    }
    const scalarChanges = (changes: ReadonlyArray<ObservedChange>) =>
      changes.map(({ type, key, previousValue, value: row }) => [
        type,
        key,
        previousValue?.value ?? null,
        row.value,
      ])
    if (mode === 'conflicting snapshot during preparation') {
      const retainedRoot = live.base
      const retainedFacade = facade.base
      const read = () => ({
        base: idsAndValues(retainedRoot.values()),
        facadeBase: idsAndValues(retainedFacade.values()),
      })
      const facadeEvents: Array<unknown> = []
      const rootEvents: Array<unknown> = []
      const rootSubscriber = live.subscribeChanges(
        (changes) => {
          rootEvents.push(
            ...scalarChanges(
              changes.filter(({ key }) => key === nextParent.id),
            ),
          )
        },
        { includeInitialState: false },
      )
      const subscriber = facade.subscribeChanges(
        (changes) => facadeEvents.push(scalarChanges(changes)),
        { includeInitialState: false },
      )
      stop = () => {
        rootSubscriber.unsubscribe()
        subscriber.unsubscribe()
      }
      let independent: ReturnType<typeof watchReceipt> | undefined
      class CompetingSnapshotIndex extends BTreeIndex {
        override update(
          key: string | number,
          previous: { value: number },
          next: { value: number },
        ) {
          if (!independent && next.value === value + 2) {
            const before = read()
            const { receipt, offeredInsert } = publishCompetingSnapshot()
            independent = watchReceipt(receipt)
            observe(competingSnapshotCut, {
              before,
              after: read(),
              synchronousApplication: receipt === true,
              offeredInsert,
            })
          }
          super.update(key, previous, next)
        }
      }
      facade.createIndex((row) => row.value, {
        indexType: CompetingSnapshotIndex,
      })
      configured = true
      const turn = () => new Promise<void>((done) => setTimeout(done, 0))
      writer.begin()
      writer.write({
        type: 'insert',
        value: { ...nextParent, value: value + 1 },
      })
      writer.write({
        type: 'update',
        value: { ...originalChild, value: value + 2 },
      })
      writer.commit()
      await turn()
      observe(invalidatedGraphCut, {
        view: read(),
        independent,
        graph: receipts[0],
        rootEvents: [...rootEvents],
        facadeEvents: [...facadeEvents],
      })
      const removal = watchReceipt(removeCompetingRow())
      await turn()
      observe('independent adapter removes its conflicting row', {
        view: read(),
        receipt: removal,
        rootEvents: [...rootEvents],
      })
      writer.begin()
      writer.write({
        type: 'update',
        value: { ...originalChild, value: value + 4 },
      })
      writer.commit()
      await turn()
      observe('following child source write applies', source.base.get(2)?.value)
      observe('next graph publication follows the rejected insert', {
        view: read(),
        graphReceipts: receipts.map((receipt) => ({ ...receipt })),
        rootEvents: [...rootEvents],
        facadeEvents: [...facadeEvents],
      })
      return
    }
    const tx = createTransaction({
      autoCommit: false,
      mutationFn: () => gate.promise,
    })
    tx.mutate(() => live.delete(1))
    settlement = tx.commit()
    void settlement.catch(() => {})
    if (replacement) {
      const facadeTx = createTransaction({
        autoCommit: false,
        mutationFn: () => facadeGate.promise,
      })
      facadeTx.mutate(() =>
        facade.update(2, { optimistic: false }, (draft) => {
          draft.value = -value
        }),
      )
      facadeSettlement = facadeTx.commit()
      void facadeSettlement.catch(() => {})
    }
    const rootEvents: Array<unknown> = []
    const facadeEvents: Array<unknown> = []
    const callbacksAtApplication: Array<[number, number]> = []
    const applicationAtCallbacks = {
      root: [] as Array<Array<string>>,
      facade: [] as Array<Array<string>>,
    }
    onRootApplied = () => {
      callbacksAtApplication.push([rootEvents.length, facadeEvents.length])
    }
    const record = (
      collection: 'root' | 'facade',
      events: Array<unknown>,
      changes: ReadonlyArray<ObservedChange>,
    ) => {
      const ordered = [...changes].sort(
        (left, right) => Number(left.key) - Number(right.key),
      )
      events.push({
        changes: scalarChanges(ordered),
        view: view(),
      })
      // Promise reactions queued before this subscriber must precede its
      // marker, even when both callbacks and resolution share one stack.
      queueMicrotask(() =>
        applicationAtCallbacks[collection].push(
          receipts.map(({ application }) => application),
        ),
      )
    }
    const subscriber = live.subscribeChanges(
      (changes) => record('root', rootEvents, changes),
      { includeInitialState: false },
    )
    const facadeSubscriber = facade.subscribeChanges(
      (changes) => record('facade', facadeEvents, changes),
      { includeInitialState: false },
    )
    stop = () => {
      subscriber.unsubscribe()
      facadeSubscriber.unsubscribe()
    }
    const cut = () => ({
      source: idsAndValues(
        [...source.values()].filter(({ kind }) => kind === 'parent'),
      ),
      view: view(),
      writes: [...writes],
      lookups: [...lookups],
      receipts: receipts.map((receipt) => ({ ...receipt })),
      rootEvents: [...rootEvents],
      facadeEvents: [...facadeEvents],
      callbacksAtApplication: [...callbacksAtApplication],
      applicationAtCallbacks: {
        root: [...applicationAtCallbacks.root],
        facade: [...applicationAtCallbacks.facade],
      },
    })
    configured = true
    writer.begin()
    writer.write({ type: 'insert', value: { ...nextParent, value: value + 1 } })
    if (replacement)
      writer.write({ type: 'update', value: { ...originalChild, value } })
    writer.commit()
    await Promise.resolve()
    observe('queued root insert', cut())
    if (mode === 'open snapshot') beginSnapshot()
    if (replacement) {
      forwardSnapshot = true
      writer.begin()
      writer.write({ type: 'update', value: { ...parent, value: value + 1 } })
      writer.write({ type: 'delete', key: nextParent.id })
      writer.write({ type: 'delete', key: omittedParent.id })
      writer.write({
        type: 'insert',
        value: { ...replacementParent, value: value + 2 },
      })
      writer.commit()
      forwardSnapshot = false
      await Promise.resolve()
      observe('complete root snapshot accepted', cut())
    }
    writer.begin()
    writer.write({ type: 'update', value: { ...parent, value: value + 2 } })
    writer.write({
      type: 'update',
      value: {
        ...(replacement ? replacementParent : nextParent),
        value: value + 3,
      },
    })
    writer.write({
      type: 'update',
      value: { ...originalChild, value: value + 4 },
    })
    writer.write({ type: 'update', value: { ...nextChild, value: value + 5 } })
    writer.commit()
    await Promise.resolve()
    observe('update of queued root', cut())
    if (mode === 'open snapshot') {
      const aborted = watchReceipt(abortSnapshot())
      await Promise.resolve()
      observe('independent snapshot abort', {
        acceptance: aborted.acceptance,
        application: aborted.application,
        view: view(),
      })
    }
    gate.resolve()
    await settlement
    if (replacement) {
      observe('root persistence settles before its facade', cut())
      facadeGate.resolve()
      await facadeSettlement
      await Promise.resolve()
    }
    observe('queued roots publish', cut())
  }, [
    () => stop?.(),
    async () => {
      gate.resolve()
      facadeGate.resolve()
      await settlement?.catch(() => {})
      await facadeSettlement?.catch(() => {})
    },
    () => live.cleanup(),
    () => source.cleanup(),
  ])
}

export function reachedQueuedRootMembership(
  value: number,
  mode: QueuedRootMembership,
  trace: ReadonlyArray<Observation>,
): boolean {
  const at = (cut: string) =>
    trace.find(({ checkpoint }) => checkpoint === cut)?.value
  if (mode === 'conflicting snapshot during preparation') {
    const snapshot = at(competingSnapshotCut) as
      | {
          after?: { base?: Array<[number, number]> }
          offeredInsert?: [number, string]
        }
      | undefined
    return (
      snapshot?.after?.base?.[1]?.[0] === 4 &&
      snapshot.after.base[1][1] === value + 40 &&
      snapshot.offeredInsert?.[0] === 4 &&
      snapshot.offeredInsert[1] === 'insert' &&
      at(invalidatedGraphCut) !== undefined &&
      at('following child source write applies') === value + 4
    )
  }
  const first = at('queued root insert') as
    | {
        source?: Array<[number, number]>
        receipts?: Array<{ acceptance: string; application: string }>
      }
    | undefined
  const second = at('update of queued root') as
    { source?: Array<[number, number]> } | undefined
  const replacement = mode === 'accepted snapshot'
  return (
    first?.source?.[1]?.[1] === value + 1 &&
    first.receipts?.[0]?.acceptance === 'fulfilled' &&
    first.receipts[0].application === 'pending' &&
    second?.source?.[1]?.[0] === (replacement ? 5 : 4) &&
    second.source[1][1] === value + 3 &&
    (!replacement ||
      at('root persistence settles before its facade') !== undefined) &&
    (mode !== 'open snapshot' || at('independent snapshot abort') !== undefined)
  )
}
