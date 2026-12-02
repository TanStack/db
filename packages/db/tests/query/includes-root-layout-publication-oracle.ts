import { createCollection } from '../../src/collection/index.js'
import { createDeferred } from '../../src/deferred.js'
import { createLiveQueryObserver } from '../../src/live-query-observer.js'
import {
  eq,
  include,
  liveQueryCollectionOptions,
} from '../../src/query/index.js'
import {
  whenSyncAccepted,
  withAcceptedReceipt,
} from '../../src/sync-receipt.js'
import { createTransaction } from '../../src/transactions.js'
import { withOracleCleanup } from '../oracle-cleanup.js'
import type { SyncAppliedReceipt, SyncConfig } from '../../src/types.js'
import type { Observation } from '../oracle-property.js'

type RootLayoutDelivery = 'direct' | 'immediate wrapper' | 'delayed wrapper'

export type RootLayoutPlan =
  | {
      delivery: RootLayoutDelivery
      held?: never
    }
  | {
      delivery: 'direct' | 'immediate wrapper'
      held: 'moved' | 'restored'
      offers?: 'membership'
      projection?: 'rows only'
      peerKey?: 'NaN'
    }

type ReceiptState = {
  accepted: boolean
  application: 'pending' | 'fulfilled' | 'rejected'
}

const acceptedRootsWait = 'two accepted root layout offers await application'
export const firstAcceptedRootWait =
  'first accepted root layout offer awaits application'

type SourceRow = {
  id: number
  group: number
  kind: 'parent' | 'child'
  rank: number
  value: number
}

function layoutInput(value: number, pairs: number, plan: RootLayoutPlan) {
  const first: SourceRow = {
    id: 1,
    group: 1,
    kind: 'parent',
    rank: (pairs % 2 === 0 ? 1 : -1) * value,
    value,
  }
  const second: SourceRow = {
    ...first,
    id: 2,
    group: 2,
    rank: 0,
    value: value + 1,
  }
  const children: Array<SourceRow> = [first, second].map((parent) => ({
    ...parent,
    id: parent.id + 2,
    kind: 'child',
    value: parent.value + 2,
  }))
  const resultKey = (id: number) =>
    plan.held && plan.peerKey === 'NaN' && id === second.id ? NaN : id
  return {
    first,
    second,
    children,
    moved: { ...first, rank: -first.rank },
    resultKey,
  }
}

// ARCHITECTURE.md, Coherent publication, requires a layout notification when
// the root order changes and projection values stay equal. Sort the two
// authored parents from scratch. The stable facades contribute the same rows
// before and after this rank-only source write. An attached LiveQueryObserver
// must see the new order at its one layout-only callback.
export function modelRootLayoutPublication(
  value: number,
  pairs: number,
  plan: RootLayoutPlan,
) {
  const { delivery, held } = plan
  const includes = !held || plan.projection !== 'rows only'
  const { first, second, children, moved, resultKey } = layoutInput(
    value,
    pairs,
    plan,
  )
  const snapshot = (parents: Array<SourceRow>, layoutRevision: number) => {
    parents.sort((left, right) => left.rank - right.rank)
    const keys = parents.map(({ id }) => id)
    return {
      keys: keys.map(resultKey),
      observerKeys: keys,
      rows: parents.map((parent) => [
        parent.id,
        parent.value,
        includes
          ? children
              .filter((child) => child.group === parent.group)
              .map((child) => [child.id, child.value])
          : [],
      ]),
      stableFacades: true,
      layoutRevision,
    }
  }
  const before = snapshot([first, second], 0)
  const after = snapshot([moved, second], 1)
  const prior = { snapshot: before, callbacks: [] }
  const published = {
    snapshot: after,
    callbacks: [{ changes: [], snapshot: after }],
  }
  if (held) {
    // The first accepted offer changes a value or removes a row privately.
    // The second restores the projected values. Compare the final order with
    // the last published snapshot.
    const receiptStates = (
      application: 'pending' | 'fulfilled',
      count = 2,
    ): Array<ReceiptState> =>
      Array.from({ length: count }, () => ({ accepted: true, application }))
    return {
      'before root layout move': prior,
      [firstAcceptedRootWait]: {
        ...prior,
        receipts: receiptStates('pending', 1),
      },
      [acceptedRootsWait]: { ...prior, receipts: receiptStates('pending') },
      'after root layout application': {
        ...(held === 'moved' ? published : prior),
        receipts: receiptStates('fulfilled'),
      },
    }
  }
  return {
    'before root layout move': prior,
    'at root layout core commit return': published,
    'after root layout source write':
      delivery === 'delayed wrapper' ? prior : published,
    'after root layout application': published,
  }
}

// Exercise a direct graph commit and wrappers that copy begin's public
// options and preserve the publication identity. The delayed wrapper gates
// forwarding after the source rank is already installed. Read the observer
// in the callback and at commit return so a missed event cannot pass on keys
// captured by a later or newly attached observer.
export async function driveRootLayoutPublication(
  value: number,
  pairs: number,
  plan: RootLayoutPlan,
  observe: (cut: string, observation: unknown) => void,
): Promise<void> {
  const { delivery, held } = plan
  const includes = !held || plan.projection !== 'rows only'
  const { first, second, children, moved, resultKey } = layoutInput(
    value,
    pairs,
    plan,
  )
  let writer!: Parameters<SyncConfig<SourceRow>['sync']>[0]
  const source = createCollection<SourceRow>({
    getKey: ({ id }) => id,
    sync: {
      rowUpdateMode: 'full',
      sync(params) {
        writer = params
        writer.begin()
        for (const row of [first, second, ...children])
          writer.write({ type: 'insert', value: row })
        writer.commit()
        writer.markReady()
      },
    },
  })
  const options = liveQueryCollectionOptions({
    getKey: ({ id }) => resultKey(id),
    query: (q) =>
      q
        .from({ parent: source })
        .where(({ parent }) => eq(parent.kind, 'parent'))
        .orderBy(({ parent }) => parent.rank)
        .select(({ parent }) => ({
          id: parent.id,
          value: parent.value,
          children: includes
            ? include(
                q
                  .from({ child: source })
                  .where(({ child }) => eq(child.kind, 'child'))
                  .where(({ child }) => eq(child.group, parent.group))
                  .select(({ child }) => ({
                    id: child.id,
                    value: child.value,
                  })),
              )
            : null,
        })),
  })
  let recordCoreReturn: (() => void) | undefined
  let gate: ReturnType<typeof createDeferred<void>> | undefined
  let offered: SyncAppliedReceipt | undefined
  const readOffered = () => offered
  let forwardedLayoutIdentity = false
  let recordingHeldReceipts = false
  const heldReceipts: Array<ReceiptState> = []
  const recordHeldReceipt = (receipt: SyncAppliedReceipt) => {
    const current: ReceiptState = {
      accepted: whenSyncAccepted(receipt) === true,
      application: receipt === true ? 'fulfilled' : 'pending',
    }
    heldReceipts.push(current)
    if (receipt !== true)
      void receipt.then(
        () => {
          current.application = 'fulfilled'
        },
        () => {
          current.application = 'rejected'
        },
      )
  }
  const live = createCollection(
    delivery === 'direct'
      ? {
          ...options,
          sync: {
            ...options.sync,
            sync(params) {
              // Observe core's return without changing options, the signal,
              // or the synchronous begin/write path.
              return options.sync.sync({
                ...params,
                commit(signal) {
                  const receipt = params.commit(signal)
                  if (recordingHeldReceipts) recordHeldReceipt(receipt)
                  recordCoreReturn?.()
                  return receipt
                },
              })
            },
          },
        }
      : {
          ...options,
          sync: {
            ...options.sync,
            sync(params) {
              let operations: Array<() => void> = []
              return options.sync.sync({
                ...params,
                begin: (input) => {
                  const copy = {
                    snapshot: input?.snapshot,
                    publication: input?.publication,
                  }
                  operations.push(() => {
                    if (recordCoreReturn)
                      forwardedLayoutIdentity ||= copy.publication !== undefined
                    params.begin(copy)
                  })
                },
                write: (change) => operations.push(() => params.write(change)),
                commit: (signal) => {
                  const batch = operations
                  operations = []
                  const forward = () => {
                    for (const operation of batch) operation()
                    const receipt = params.commit(signal)
                    if (recordingHeldReceipts) recordHeldReceipt(receipt)
                    recordCoreReturn?.()
                    return receipt
                  }
                  if (!gate) return (offered = forward())
                  const forwarded = gate.promise.then(() => ({
                    receipt: forward(),
                  }))
                  return (offered = withAcceptedReceipt(
                    forwarded.then(async ({ receipt }) => {
                      await receipt
                    }),
                    forwarded.then(async ({ receipt }) => {
                      await whenSyncAccepted(receipt)
                    }),
                  ))
                },
              })
            },
          },
        },
  )
  const observer = createLiveQueryObserver(live, { mode: 'wholesale' })
  const persistence = createDeferred<void>()
  let settlement: Promise<unknown> | undefined
  return withOracleCleanup(async () => {
    await live.preload()
    const facades = [first.id, second.id].map(
      (id) => live.get(resultKey(id))?.children,
    )
    const initialRevision = observer.getSnapshot().layoutRevision
    const snapshot = () => {
      const observed = observer.getSnapshot()
      const rows = observed.data as ReadonlyArray<
        NonNullable<ReturnType<typeof live.get>>
      >
      return {
        keys: [...live.keys()],
        observerKeys: rows.map(({ id }) => id),
        rows: rows.map(({ id, value, children }) => [
          id,
          value,
          (children?.toArray ?? []).map(
            (child: Pick<SourceRow, 'id' | 'value'>) => [child.id, child.value],
          ),
        ]),
        stableFacades:
          facades.every(
            (facade, index) =>
              live.get(resultKey(index + 1))?.children === facade,
          ) && rows.every(({ id, children }) => children === facades[id - 1]),
        layoutRevision: observed.layoutRevision - initialRevision,
      }
    }
    const callbacks: Array<unknown> = []
    observer.subscribe((changes) => {
      callbacks.push({
        changes: changes?.map(({ type, key }) => ({ type, key })),
        snapshot: snapshot(),
      })
    })
    callbacks.length = 0
    const expectedProjectionReached = includes
      ? facades[0] !== facades[1] &&
        facades.every((facade) => facade?.size === 1)
      : facades.every((facade) => facade === null)
    const publication = () => ({
      snapshot: snapshot(),
      callbacks: [...callbacks],
    })
    observe('before root layout move', publication())
    if (held) {
      // Leave a nonoptimistic root mutation in persistence, so both source
      // updates reach root acceptance without changing reads.
      const transaction = createTransaction({
        autoCommit: false,
        mutationFn: () => persistence.promise,
      })
      const holdingKey = plan.peerKey === 'NaN' ? first.id : second.id
      transaction.mutate(() =>
        live.update(holdingKey, { optimistic: false }, (row) => {
          row.value = -1
        }),
      )
      settlement = transaction.commit()
      recordingHeldReceipts = true
      const receipts = () => heldReceipts.map((state) => ({ ...state }))
      recordCoreReturn = () =>
        observe(
          heldReceipts.length === 1 ? firstAcceptedRootWait : acceptedRootsWait,
          {
            ...publication(),
            receipts: receipts(),
          },
        )
      const membership = plan.offers === 'membership'
      const firstOffer = {
        ...(held === 'restored' ? moved : first),
        value: value + 2,
      }
      const finalOffer = held === 'restored' ? first : moved
      const update = (type: 'delete' | 'insert' | 'update', row: SourceRow) => {
        writer.begin()
        writer.write({ type, value: row })
        writer.commit()
        const applied = source.base.get(row.id)
        return type === 'delete'
          ? applied === undefined
          : applied?.value === row.value && applied.rank === row.rank
      }
      const authoredPrefix = update(
        membership ? 'delete' : 'update',
        firstOffer,
      )
      const authoredFinal = update(membership ? 'insert' : 'update', finalOffer)
      observe(
        'root layout history entered',
        transaction.state === 'persisting' &&
          authoredPrefix &&
          authoredFinal &&
          expectedProjectionReached,
      )
      persistence.resolve()
      await settlement
      await Promise.resolve()
      observe('after root layout application', {
        ...publication(),
        receipts: receipts(),
      })
      return
    }
    recordCoreReturn = () =>
      observe('at root layout core commit return', publication())
    if (delivery === 'delayed wrapper') gate = createDeferred<void>()
    offered = undefined

    writer.begin()
    writer.write({ type: 'update', value: moved })
    writer.commit()
    observe('after root layout source write', publication())
    observe(
      'root layout history entered',
      source.get(first.id)?.rank === moved.rank &&
        expectedProjectionReached &&
        (delivery === 'direct' || readOffered() !== undefined),
    )
    gate?.resolve()
    await readOffered()
    if (delivery !== 'direct')
      observe(
        'wrapper forwarded the root layout identity',
        forwardedLayoutIdentity,
      )
    observe('after root layout application', publication())
  }, [
    () => {
      persistence.resolve()
      return settlement
    },
    () => observer.dispose(),
    () => live.cleanup(),
    () => source.cleanup(),
  ])
}

export function reachedRootLayoutPublication(
  { delivery, held }: RootLayoutPlan,
  trace: ReadonlyArray<Observation>,
) {
  const observed = (cut: string) =>
    trace.some(({ checkpoint, value }) => checkpoint === cut && value === true)
  if (held) {
    const pendingAt = (cut: string, count: number) => {
      const pending = trace.find(({ checkpoint }) => checkpoint === cut)
        ?.value as { receipts?: Array<ReceiptState> } | undefined
      return (
        pending?.receipts?.length === count &&
        pending.receipts.every(
          ({ accepted, application }) => accepted && application === 'pending',
        )
      )
    }
    return (
      observed('root layout history entered') &&
      pendingAt(firstAcceptedRootWait, 1) &&
      pendingAt(acceptedRootsWait, 2)
    )
  }
  return (
    observed('root layout history entered') &&
    (delivery === 'direct' ||
      observed('wrapper forwarded the root layout identity'))
  )
}
