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
import { withOracleCleanup } from '../oracle-cleanup.js'
import type { SyncAppliedReceipt, SyncConfig } from '../../src/types.js'
import type { Observation } from '../oracle-property.js'

export type RootLayoutDelivery =
  'direct' | 'immediate wrapper' | 'delayed wrapper'

type SourceRow = {
  id: number
  group: number
  kind: 'parent' | 'child'
  rank: number
  value: number
}

function layoutInput(value: number, pairs: number) {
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
  return { first, second, children, moved: { ...first, rank: -first.rank } }
}

// ARCHITECTURE.md, Coherent publication, requires a layout notification when
// the root order changes and projection values stay equal. Sort the two
// authored parents from scratch. The stable facades contribute the same rows
// before and after this rank-only source write. An attached LiveQueryObserver
// must see the new order at its one layout-only callback.
export function modelRootLayoutPublication(
  value: number,
  pairs: number,
  delivery: RootLayoutDelivery,
) {
  const { first, second, children, moved } = layoutInput(value, pairs)
  const snapshot = (parents: Array<SourceRow>, layoutRevision: number) => {
    parents.sort((left, right) => left.rank - right.rank)
    const keys = parents.map(({ id }) => id)
    return {
      keys,
      observerKeys: keys,
      rows: parents.map((parent) => [
        parent.id,
        parent.value,
        children
          .filter((child) => child.group === parent.group)
          .map((child) => [child.id, child.value]),
      ]),
      stableFacades: true,
      layoutRevision,
    }
  }
  const before = snapshot([first, second], 0)
  const after = snapshot([moved, second], 1)
  const held = { snapshot: before, callbacks: [] }
  const published = {
    snapshot: after,
    callbacks: [{ changes: [], snapshot: after }],
  }
  return {
    'before root layout move': held,
    'at root layout core commit return': published,
    'after root layout source write':
      delivery === 'delayed wrapper' ? held : published,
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
  delivery: RootLayoutDelivery,
  observe: (cut: string, observation: unknown) => void,
): Promise<void> {
  const { first, second, children, moved } = layoutInput(value, pairs)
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
    getKey: ({ id }) => id,
    query: (q) =>
      q
        .from({ parent: source })
        .where(({ parent }) => eq(parent.kind, 'parent'))
        .orderBy(({ parent }) => parent.rank)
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
  let recordCoreReturn: (() => void) | undefined
  let gate: ReturnType<typeof createDeferred<void>> | undefined
  let offered: SyncAppliedReceipt | undefined
  const readOffered = () => offered
  let forwardedLayoutIdentity = false
  const live = createCollection(
    delivery === 'direct'
      ? options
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
  return withOracleCleanup(async () => {
    await live.preload()
    const facades = [live.get(1)?.children, live.get(2)?.children]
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
          children.toArray.map((child: Pick<SourceRow, 'id' | 'value'>) => [
            child.id,
            child.value,
          ]),
        ]),
        stableFacades:
          facades.every(
            (facade, index) => live.get(index + 1)?.children === facade,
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
    const publication = () => ({
      snapshot: snapshot(),
      callbacks: [...callbacks],
    })
    observe('before root layout move', publication())
    recordCoreReturn = () =>
      observe('at root layout core commit return', publication())
    if (delivery === 'delayed wrapper') gate = createDeferred<void>()
    offered = undefined

    writer.begin()
    writer.write({ type: 'update', value: moved })
    writer.commit()
    if (delivery === 'direct') recordCoreReturn()
    observe('after root layout source write', publication())
    observe(
      'root layout history entered',
      source.get(first.id)?.rank === moved.rank &&
        facades[0] !== facades[1] &&
        facades.every((facade) => facade?.size === 1) &&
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
  }, [() => observer.dispose(), () => live.cleanup(), () => source.cleanup()])
}

export function reachedRootLayoutPublication(
  delivery: RootLayoutDelivery,
  trace: ReadonlyArray<Observation>,
) {
  const observed = (cut: string) =>
    trace.some(({ checkpoint, value }) => checkpoint === cut && value === true)
  return (
    observed('root layout history entered') &&
    (delivery === 'direct' ||
      observed('wrapper forwarded the root layout identity'))
  )
}
