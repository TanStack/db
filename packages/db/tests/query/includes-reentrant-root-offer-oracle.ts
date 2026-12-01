import { createCollection } from '../../src/collection/index.js'
import { createDeferred } from '../../src/deferred.js'
import { BasicIndex } from '../../src/indexes/basic-index.js'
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
import type { SyncConfig } from '../../src/types.js'
import type { Observation } from '../oracle-property.js'

/**
 * A root offer that core accepts during older child-only preparation inherits
 * the earlier facade dependency. Failure of that preparation stops the root
 * with its original cause, even if another transaction still holds the root.
 * Acceptance remains fulfilled. Successful preparation and forwarding after
 * the older failure are neighboring controls. See Coherent publication in
 * live/ARCHITECTURE.md.
 */
export const reentrantRootOfferCases = [
  'a facade index forwards the buffered root offer before throwing',
  'a facade index forwards the buffered root offer and returns',
  'a facade index throws before the buffered root offer is forwarded',
] as const

type History = {
  keyOffset: number
  value: number
  scenario: (typeof reentrantRootOfferCases)[number]
}
type Row = {
  id: number
  group: number
  kind: 'parent' | 'child'
  value: number
}
type VisibleRows = ReadonlyArray<number | undefined>
type Recipient = 'first facade' | 'second facade' | 'root'
type Event = { recipient: Recipient; rows: VisibleRows }
type Receipt = { acceptance: string; application: string }

const holding = 'the root offer waits while both transactions persist'
const preparing = 'the second facade prepares its child-only write'
const releasedFacade = 'the second facade releases the older group'
const releasedRoot = 'the accepted root offer settles'
const originalCause = 'original cause'

function schedule(scenario: History['scenario']) {
  return {
    throws: scenario !== reentrantRootOfferCases[1],
    forwardsDuringPreparation: scenario !== reentrantRootOfferCases[2],
  }
}

// The root receipt follows the outcome of the earlier required facade.
// The last public snapshot supplies the failure result independently of
// staging or how the graph groups legal success callbacks.
export function modelReentrantRootOffer({ value, scenario }: History) {
  const { throws, forwardsDuringPreparation } = schedule(scenario)
  const prior = [0, 0, 0]
  const childResult = [0, value + 1, value + 2]
  const complete = [value, value + 1, value + 2]
  const ready = ['ready', 'ready', 'ready']
  const childCallbacks = (rows: VisibleRows): Array<Event> => [
    { recipient: 'first facade', rows },
    { recipient: 'second facade', rows },
  ]
  const settledCallbacks = (rows: VisibleRows): Array<Event> => [
    { recipient: 'first facade', rows },
    { recipient: 'root', rows: complete },
    { recipient: 'second facade', rows },
  ]
  const heldReceipt = (acceptance: string): Receipt => ({
    acceptance,
    application: 'pending',
  })
  const facadeSettlement = {
    rows: throws ? prior : childResult,
    statuses: throws ? ['ready', 'ready', 'crashed'] : ready,
    causes: [false, throws],
    receipt: heldReceipt(forwardsDuringPreparation ? 'fulfilled' : 'pending'),
    events: throws ? [] : childCallbacks(childResult),
    scheduledFailures: throws ? [originalCause] : [],
  }
  const rootSettlement = {
    rows: throws ? prior : complete,
    statuses: throws ? ['crashed', 'ready', 'crashed'] : ready,
    causes: [throws, throws],
    receipt: {
      acceptance: 'fulfilled',
      application: throws ? originalCause : 'fulfilled',
    },
    events: throws ? [] : settledCallbacks(childResult),
    scheduledFailures: throws ? [originalCause] : [],
  }
  return [
    {
      checkpoint: holding,
      value: {
        rows: prior,
        statuses: ready,
        causes: [false, false],
        receipt: heldReceipt('pending'),
        events: [],
        scheduledFailures: [],
        transactions: ['persisting', 'persisting'],
        sourceRows: complete,
        buffered: true,
      },
    },
    {
      checkpoint: preparing,
      value: {
        acceptedInCore: forwardsDuringPreparation ? true : null,
        pendingInCore: forwardsDuringPreparation ? true : null,
        rows: prior,
        rootTransaction: 'persisting',
      },
    },
    {
      checkpoint: releasedFacade,
      value: facadeSettlement,
      alternatives: throws
        ? []
        : [{ ...facadeSettlement, rows: prior, events: [] }],
    },
    {
      checkpoint: releasedRoot,
      value: rootSettlement,
      alternatives: throws
        ? []
        : [{ ...rootSettlement, events: settledCallbacks(complete) }],
    },
  ]
}

export function reachedReentrantRootOffer(
  { scenario, value }: History,
  trace: ReadonlyArray<Observation>,
): boolean {
  const { forwardsDuringPreparation } = schedule(scenario)
  const before = trace.find(({ checkpoint }) => checkpoint === holding)
    ?.value as
    | {
        transactions: Array<string>
        buffered: boolean
        sourceRows: VisibleRows
      }
    | undefined
  const callback = trace.find(({ checkpoint }) => checkpoint === preparing)
    ?.value as
    | {
        acceptedInCore: boolean | null
        pendingInCore: boolean | null
        rootTransaction: string
      }
    | undefined
  return (
    before?.buffered === true &&
    before.transactions.length === 2 &&
    before.transactions.every((state) => state === 'persisting') &&
    JSON.stringify(before.sourceRows) ===
      JSON.stringify([value, value + 1, value + 2]) &&
    callback?.rootTransaction === 'persisting' &&
    callback.acceptedInCore === (forwardsDuringPreparation ? true : null) &&
    callback.pendingInCore === (forwardsDuringPreparation ? true : null)
  )
}

// A cumulative callback recording keeps the same event and read after
// the next publication. The model leaves callback order among Collections
// open, so correlate the observations by recipient and captured rows.
export function preservesReentrantRootOfferEvents(
  trace: ReadonlyArray<Observation>,
): boolean {
  const eventsAt = (checkpoint: string) => {
    const observation = trace.find((entry) => entry.checkpoint === checkpoint)
      ?.value as { events: Array<Event> }
    return observation.events
  }
  const settled = eventsAt(releasedRoot)
  return eventsAt(releasedFacade).every((before) =>
    settled.some((after) => JSON.stringify(before) === JSON.stringify(after)),
  )
}

export async function driveReentrantRootOffer(
  { keyOffset, value, scenario }: History,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const makeParent = (group: number): Row => ({
    id: keyOffset + group,
    group,
    kind: 'parent',
    value: 0,
  })
  const makeChild = (group: number): Row => ({
    id: keyOffset + group + 2,
    group,
    kind: 'child',
    value: 0,
  })
  const firstParent = makeParent(1)
  const secondParent = makeParent(2)
  const firstChild = makeChild(1)
  const secondChild = makeChild(2)
  let sourceSync!: Parameters<SyncConfig<Row>['sync']>[0]
  const source = createCollection<Row>({
    getKey: (row) => row.id,
    sync: {
      rowUpdateMode: 'full',
      sync(params) {
        sourceSync = params
        params.begin()
        for (const row of [firstParent, secondParent, firstChild, secondChild])
          params.write({ type: 'insert', value: row })
        params.commit()
        params.markReady()
      },
    },
  })
  const options = liveQueryCollectionOptions({
    getKey: (row) => row.id,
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
  const fault = new Error('child-only facade index preparation failed')
  const failureOf = (error: unknown) =>
    error === fault ? originalCause : 'unexpected rejection'
  const receipt: Receipt = { acceptance: 'pending', application: 'pending' }
  type CoreCut = {
    acceptedInCore: boolean | null
    pendingInCore: boolean | null
  }
  let forwardRootOffer: (() => CoreCut) | undefined
  let bufferNextRoot = false
  const root = createCollection({
    ...options,
    sync: {
      ...options.sync,
      sync(params) {
        let writes: Array<() => void> = []
        return options.sync.sync({
          ...params,
          begin(input) {
            writes.push(() => params.begin(input))
          },
          write(change) {
            writes.push(() => params.write(change))
          },
          commit(signal) {
            const batch = writes
            writes = []
            const forward = () => {
              for (const write of batch) write()
              return params.commit(signal)
            }
            if (!bufferNextRoot) return forward()
            bufferNextRoot = false
            const accepted = createDeferred<void>()
            const applied = createDeferred<void>()
            void accepted.promise.then(
              () => {
                receipt.acceptance = 'fulfilled'
              },
              (error) => {
                receipt.acceptance = failureOf(error)
              },
            )
            void applied.promise.then(
              () => {
                receipt.application = 'fulfilled'
              },
              (error) => {
                receipt.application = failureOf(error)
              },
            )
            forwardRootOffer = () => {
              forwardRootOffer = undefined
              const coreReceipt = forward()
              const coreAcceptance = whenSyncAccepted(coreReceipt)
              void Promise.resolve(coreAcceptance).then(
                () => accepted.resolve(),
                accepted.reject,
              )
              void Promise.resolve(coreReceipt).then(
                () => applied.resolve(),
                applied.reject,
              )
              return {
                acceptedInCore: coreAcceptance === true,
                pendingInCore: coreReceipt !== true,
              }
            }
            return withAcceptedReceipt(applied.promise, accepted.promise)
          },
        })
      },
    },
  })
  const gate = createDeferred<void>()
  const rootGate = createDeferred<void>()
  let facadeSettlement: Promise<unknown> | undefined
  let rootSettlement: Promise<unknown> | undefined
  const subscriptions: Array<() => void> = []
  const scheduledFailures: Array<string> = []
  const queue = globalThis.queueMicrotask
  const nextTurn = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
  return withOracleCleanup(async () => {
    await root.preload()
    const first = root.get(firstParent.id)!.children
    const second = root.get(secondParent.id)!.children
    const { throws, forwardsDuringPreparation } = schedule(scenario)
    const events: Array<Event> = []
    const rows = (): VisibleRows => [
      root.base.get(secondParent.id)?.value,
      first.base.get(firstChild.id)?.value,
      second.base.get(secondChild.id)?.value,
    ]
    const record =
      (recipient: Recipient) => (changes: ReadonlyArray<unknown>) => {
        if (changes.length > 0) events.push({ recipient, rows: rows() })
      }
    for (const [recipient, collection] of [
      ['root', root],
      ['first facade', first],
      ['second facade', second],
    ] as const) {
      const subscription = collection.subscribeChanges(record(recipient), {
        includeInitialState: false,
      })
      subscriptions.push(() => subscription.unsubscribe())
    }
    const snapshot = () => ({
      rows: rows(),
      statuses: [root.status, first.status, second.status],
      causes: [
        root.health.error?.cause === fault,
        second.health.error?.cause === fault,
      ],
      receipt: { ...receipt },
      events: [...events].sort((left, right) =>
        left.recipient.localeCompare(right.recipient),
      ),
      scheduledFailures: [...scheduledFailures],
    })
    const rootWork = createTransaction({
      autoCommit: false,
      mutationFn: () => rootGate.promise,
    })
    let readyToForward = false
    class ForwardRootOfferIndex extends BasicIndex {
      override update(key: string | number, before: unknown, after: unknown) {
        if (readyToForward) {
          readyToForward = false
          const coreCut = forwardsDuringPreparation
            ? forwardRootOffer?.()
            : { acceptedInCore: null, pendingInCore: null }
          observe(preparing, {
            ...coreCut,
            rows: rows(),
            rootTransaction: rootWork.state,
          })
          if (throws) throw fault
        }
        super.update(key, before, after)
      }
    }
    second.createIndex((row: Pick<Row, 'value'>) => row.value, {
      indexType: ForwardRootOfferIndex,
    })
    const facadeWork = createTransaction({
      autoCommit: false,
      mutationFn: () => gate.promise,
    })
    facadeWork.mutate(() =>
      second.update(
        secondChild.id,
        { optimistic: false },
        (row: Pick<Row, 'value'>) => {
          row.value = -1
        },
      ),
    )
    facadeSettlement = facadeWork.commit()
    rootWork.mutate(() =>
      root.update(
        firstParent.id,
        { optimistic: false },
        (row: Pick<Row, 'value'>) => {
          row.value = -1
        },
      ),
    )
    rootSettlement = rootWork.commit().catch((error: unknown) => {
      if (error !== fault) throw error
    })

    sourceSync.begin()
    sourceSync.write({
      type: 'update',
      value: { ...firstChild, value: value + 1 },
    })
    sourceSync.write({
      type: 'update',
      value: { ...secondChild, value: value + 2 },
    })
    await sourceSync.commit()
    bufferNextRoot = true
    sourceSync.begin()
    sourceSync.write({ type: 'update', value: { ...secondParent, value } })
    await sourceSync.commit()
    observe(holding, {
      ...snapshot(),
      transactions: [facadeWork.state, rootWork.state],
      sourceRows: [
        source.base.get(secondParent.id)?.value,
        source.base.get(firstChild.id)?.value,
        source.base.get(secondChild.id)?.value,
      ],
      buffered: forwardRootOffer !== undefined,
    })

    // Resuming the facade group uses a real host microtask. Record only
    // the authored error at that boundary and keep the task order intact.
    globalThis.queueMicrotask = (callback) =>
      queue(() => {
        try {
          callback()
        } catch (error) {
          if (error !== fault) throw error
          scheduledFailures.push(failureOf(error))
        }
      })
    readyToForward = true
    gate.resolve()
    await facadeSettlement
    await nextTurn()
    observe(releasedFacade, snapshot())
    if (!forwardsDuringPreparation) forwardRootOffer?.()
    rootGate.resolve()
    await rootSettlement
    await nextTurn()
    observe(releasedRoot, snapshot())
  }, [
    () => gate.resolve(),
    () => rootGate.resolve(),
    () => facadeSettlement,
    () => rootSettlement,
    () => {
      globalThis.queueMicrotask = queue
    },
    () => {
      for (const stop of subscriptions) stop()
    },
    () => root.cleanup(),
    () => source.cleanup(),
  ])
}
