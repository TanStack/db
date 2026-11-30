import fc from 'fast-check'
import { createCollection } from '../src/collection/index.js'
import { createDeferred } from '../src/deferred.js'
import { BasicIndex } from '../src/indexes/basic-index.js'
import { BTreeIndex } from '../src/indexes/btree-index.js'
import { whenSyncAccepted } from '../src/sync-receipt.js'
import { createTransaction } from '../src/transactions.js'
import { withCollectionCleanup } from './index-update-support'
import type { SyncConfig } from '../src/types.js'
import type { Observation, Verdict } from './oracle-config.js'

/**
 * A queued source write owns one publication. Every retained index must agree
 * with the applied base when the row callback or the crash callback reads it.
 * The model derives lookup membership from the prior and applied rows. The
 * driver uses both built-in index types through ordinary Collection sync.
 *
 * A row callback queues a microtask before the already-attached reaction to
 * the applied receipt can run. Moving receipt resolution earlier would reverse
 * those two observations even if both callbacks still read the same rows.
 */

export const queuedApplicationStates = [
  'BasicIndex applies the queued write',
  'BasicIndex fails the queued write',
  'BTreeIndex applies the queued write',
  'BTreeIndex fails the queued write',
  'BasicIndex applies with an earlier registered index',
  'BasicIndex fails with an earlier registered index',
  'BTreeIndex applies with an earlier registered index',
  'BTreeIndex fails with an earlier registered index',
  'BasicIndex applies two writes in one batch',
  'BasicIndex fails after an earlier row in the same batch',
  'BTreeIndex applies two writes in one batch',
  'BTreeIndex fails after an earlier row in the same batch',
  'BasicIndex fails after accepting an independent write',
  'BTreeIndex fails after accepting an independent write',
] as const

export const queuedApplicationArbitrary = fc.record({
  scenario: fc.constantFrom(...queuedApplicationStates),
  key: fc.nat({ max: 20 }),
  next: fc.integer({ min: 3, max: 50 }),
})
export type QueuedApplicationHistory = {
  scenario: (typeof queuedApplicationStates)[number]
  key: number
  next: number
}

export function modelQueuedApplication({
  scenario,
  next,
}: QueuedApplicationHistory) {
  const fails = scenario.includes(`fails`)
  const hasCompanion = scenario.includes(`an earlier registered index`)
  const hasIndependentWrite = scenario.includes(`an independent write`)
  const hasEarlierEvent = scenario.includes(`batch`)
  const priorBase = [0, 2]
  const nextBase = [next, hasEarlierEvent ? 1 : 2]
  const priorIndex = { byValue: [[0], [1], [], []], order: [0, 1] }
  const nextIndex = {
    byValue: [[], hasEarlierEvent ? [] : [1], hasEarlierEvent ? [1] : [], [0]],
    order: [1, 0],
  }
  const priorIndexes = hasCompanion ? [priorIndex, priorIndex] : [priorIndex]
  const nextIndexes = hasCompanion ? [nextIndex, nextIndex] : [nextIndex]
  return {
    held: {
      base: priorBase,
      indexes: priorIndexes,
      indexUpdateEntered: false,
      acceptance: `fulfilled`,
      application: `pending`,
      callbackReads: [],
    },
    finished: {
      base: fails ? priorBase : nextBase,
      indexes: fails ? priorIndexes : nextIndexes,
      indexUpdateEntered: true,
      status: fails ? `crashed` : `ready`,
      hasOriginalCause: fails,
      acceptance: `fulfilled`,
      application: fails ? `original cause` : `fulfilled`,
      delivery: fails ? [] : [`row callback`, `applied receipt`],
      independent: hasIndependentWrite
        ? {
            base: next + 1,
            indexKeys: [2],
            acceptance: true,
            application: `fulfilled`,
          }
        : null,
      callbackReads: fails
        ? [
            [`health`, priorBase, priorIndexes],
            ...(hasIndependentWrite
              ? [[`rows`, priorBase, priorIndexes, next + 1]]
              : []),
            [`status`, priorBase, priorIndexes],
          ]
        : [
            [
              `rows`,
              nextBase,
              nextIndexes,
              ...(hasEarlierEvent ? [1, next] : [next]),
            ],
          ],
    },
  }
}

export async function driveQueuedApplication(
  { scenario, key, next }: QueuedApplicationHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  type Row = { id: number; value: number }
  const fault = new Error(`Index rejected the accepted sync update`)
  const fails = scenario.includes(`fails`)
  const hasCompanion = scenario.includes(`an earlier registered index`)
  const hasIndependentWrite = scenario.includes(`an independent write`)
  const hasEarlierEvent = scenario.includes(`batch`)
  const IndexType = scenario.startsWith(`BasicIndex`) ? BasicIndex : BTreeIndex
  const CompanionType = IndexType === BasicIndex ? BTreeIndex : BasicIndex
  let sync!: Parameters<SyncConfig<Row, number>[`sync`]>[0]
  const collection = createCollection<Row, number>({
    getKey: (row) => row.id,
    sync: {
      rowUpdateMode: `full`,
      sync(actions) {
        sync = actions
        sync.begin()
        sync.write({ type: `insert`, value: { id: key, value: 0 } })
        sync.write({ type: `insert`, value: { id: key + 1, value: 2 } })
        sync.commit()
        sync.markReady()
      },
    },
  })
  await withCollectionCleanup(collection, async () => {
    await collection.preload()
    let indexUpdateEntered = false
    const independentWrite: {
      receipt?: ReturnType<typeof sync.commit>
      application: string
    } = { application: `missing` }
    const companion = hasCompanion
      ? collection.createIndex((row) => row.value, {
          indexType: CompanionType,
        })
      : undefined
    const index = collection.createIndex((row) => row.value, {
      indexType: IndexType,
      options: {
        compareFn: (left: unknown, right: unknown) => {
          if (left === next || right === next) {
            indexUpdateEntered = true
            if (hasIndependentWrite && !independentWrite.receipt) {
              sync.begin()
              sync.write({
                type: `insert`,
                value: { id: key + 2, value: next + 1 },
              })
              const receipt = sync.commit()
              independentWrite.receipt = receipt
              independentWrite.application = `pending`
              void Promise.resolve(receipt).then(
                () => {
                  independentWrite.application = `fulfilled`
                },
                (error: unknown) => {
                  independentWrite.application =
                    error === fault ? `original cause` : `other rejection`
                },
              )
            }
            if (fails) throw fault
          }
          return Number(left) - Number(right)
        },
      },
    })
    const base = () =>
      [key, key + 1].map((id) => collection.base.get(id)?.value)
    const retained = companion ? [companion, index] : [index]
    const publicIndexes = () =>
      retained.map((retainedIndex) => ({
        byValue: [0, 2, 1, next].map((value) =>
          [...retainedIndex.equalityLookup(value)].map((id) => id - key),
        ),
        order: retainedIndex.takeFromStart(2).map((id) => id - key),
      }))
    const delivery: Array<string> = []
    const callbackReads: Array<
      [
        string,
        ReturnType<typeof base>,
        ReturnType<typeof publicIndexes>,
        ...Array<number>,
      ]
    > = []
    const rows = collection.subscribeChanges(
      (changes) => {
        callbackReads.push([
          `rows`,
          base(),
          publicIndexes(),
          ...changes
            .map(({ value }) => value.value)
            .sort((left, right) => left - right),
        ])
        if (!fails) queueMicrotask(() => delivery.push(`row callback`))
      },
      { includeInitialState: false },
    )
    const status = collection.on(`status:crashed`, () => {
      callbackReads.push([`status`, base(), publicIndexes()])
    })
    const health = collection.on(`health:change`, () => {
      if (collection.health.error?.cause === fault)
        callbackReads.push([`health`, base(), publicIndexes()])
    })
    const gate = createDeferred<void>()
    const local = createTransaction({
      autoCommit: false,
      mutationFn: () => gate.promise,
    })
    local.mutate(() =>
      collection.update(key, { optimistic: false }, (row) => {
        row.value = -1
      }),
    )
    const settled = local.commit().catch((error: unknown) => {
      if (error !== fault) throw error
    })
    try {
      sync.begin()
      if (hasEarlierEvent)
        sync.write({ type: `update`, value: { id: key + 1, value: 1 } })
      sync.write({ type: `update`, value: { id: key, value: next } })
      const receipt = sync.commit()
      const outcomes = { acceptance: `pending`, application: `pending` }
      for (const [phase, result] of [
        [`acceptance`, whenSyncAccepted(receipt)],
        [`application`, receipt],
      ] as const) {
        void Promise.resolve(result).then(
          () => {
            outcomes[phase] = `fulfilled`
            if (!fails && phase === `application`)
              delivery.push(`applied receipt`)
          },
          (error: unknown) => {
            outcomes[phase] =
              error === fault ? `original cause` : `other rejection`
          },
        )
      }
      await Promise.resolve()
      observe(`queued source write is held`, {
        base: base(),
        indexes: publicIndexes(),
        indexUpdateEntered,
        ...outcomes,
        callbackReads: [...callbackReads],
      })
      gate.resolve()
      await settled
      await Promise.resolve()
      const independentReceipt = independentWrite.receipt
      observe(`queued source application finishes`, {
        base: base(),
        indexes: publicIndexes(),
        indexUpdateEntered,
        status: collection.status,
        hasOriginalCause: collection.health.error?.cause === fault,
        ...outcomes,
        delivery,
        independent: hasIndependentWrite
          ? {
              base: collection.base.get(key + 2)?.value,
              indexKeys: [...index.equalityLookup(next + 1)].map(
                (id) => id - key,
              ),
              acceptance:
                independentReceipt &&
                whenSyncAccepted(independentReceipt) === true,
              application: independentWrite.application,
            }
          : null,
        callbackReads: [...callbackReads].sort(([left], [right]) =>
          left.localeCompare(right),
        ),
      })
    } finally {
      gate.resolve()
      await settled
      rows.unsubscribe()
      status()
      health()
    }
  })
}

export function reachedQueuedApplication(
  { scenario }: QueuedApplicationHistory,
  trace: ReadonlyArray<Observation>,
) {
  const held = trace[0]?.value as { indexUpdateEntered?: boolean } | undefined
  const finished = trace[1]?.value as
    { indexUpdateEntered?: boolean } | undefined
  return held?.indexUpdateEntered === false &&
    finished?.indexUpdateEntered === true
    ? [scenario]
    : []
}

export function checkQueuedApplication(
  _history: QueuedApplicationHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof modelQueuedApplication>,
): Verdict {
  for (const [index, value] of [expected.held, expected.finished].entries()) {
    const actual = trace[index]
    if (JSON.stringify(actual?.value) === JSON.stringify(value)) continue
    return {
      kind: `violation`,
      checkpoint: actual?.checkpoint ?? `queued source application trace`,
      law: `Only applied rows enter the exposed authoritative base`,
      difference: `The base, receipt, or callback observed a different application`,
      values: { expected: value, actual: actual?.value },
    }
  }
  return { kind: `pass` }
}
