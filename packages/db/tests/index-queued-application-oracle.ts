import fc from 'fast-check'
import { createCollection } from '../src/collection/index.js'
import { createDeferred } from '../src/deferred.js'
import { BasicIndex } from '../src/indexes/basic-index.js'
import { BTreeIndex } from '../src/indexes/btree-index.js'
import { whenSyncAccepted } from '../src/sync-receipt.js'
import { createTransaction } from '../src/transactions.js'
import { withCollectionCleanup } from './index-update-support'
import type { BaseIndex } from '../src/indexes/base-index.js'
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
  const priorIndex = { byValue: [[0], [1], [], []], order: [0, 1], count: 2 }
  const nextIndex = {
    byValue: [[], hasEarlierEvent ? [] : [1], hasEarlierEvent ? [1] : [], [0]],
    order: [1, 0],
    count: 2,
  }
  const priorIndependent = hasIndependentWrite
    ? { base: null, indexKeys: [] }
    : null
  const appliedIndependent = { base: next + 1, indexKeys: [2] }
  const priorIndexes = hasCompanion ? [priorIndex, priorIndex] : [priorIndex]
  const nextIndexes = hasCompanion ? [nextIndex, nextIndex] : [nextIndex]
  const independentIndexes = [{ ...priorIndex, order: [0, 1, 2], count: 3 }]
  const finalIndexes = hasIndependentWrite
    ? independentIndexes
    : fails
      ? priorIndexes
      : nextIndexes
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
      indexes: finalIndexes,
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
            [`health`, priorBase, priorIndexes, priorIndependent],
            ...(hasIndependentWrite
              ? [
                  [
                    `rows`,
                    priorBase,
                    independentIndexes,
                    appliedIndependent,
                    next + 1,
                  ],
                ]
              : []),
            [`status`, priorBase, priorIndexes, priorIndependent],
          ]
        : [
            [
              `rows`,
              nextBase,
              nextIndexes,
              null,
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
        order: retainedIndex.takeFromStart(4).map((id) => id - key),
        count: retainedIndex.keyCount,
      }))
    const independentRowsAndIndex = () =>
      hasIndependentWrite
        ? {
            base: collection.base.get(key + 2)?.value ?? null,
            indexKeys: [...index.equalityLookup(next + 1)].map(
              (id) => id - key,
            ),
          }
        : null
    const delivery: Array<string> = []
    const callbackReads: Array<
      [
        string,
        ReturnType<typeof base>,
        ReturnType<typeof publicIndexes>,
        ReturnType<typeof independentRowsAndIndex>,
        ...Array<number>,
      ]
    > = []
    const rows = collection.subscribeChanges(
      (changes) => {
        callbackReads.push([
          `rows`,
          base(),
          publicIndexes(),
          independentRowsAndIndex(),
          ...changes
            .map(({ value }) => value.value)
            .sort((left, right) => left - right),
        ])
        if (!fails) queueMicrotask(() => delivery.push(`row callback`))
      },
      { includeInitialState: false },
    )
    const status = collection.on(`status:crashed`, () => {
      callbackReads.push([
        `status`,
        base(),
        publicIndexes(),
        independentRowsAndIndex(),
      ])
    })
    const health = collection.on(`health:change`, () => {
      if (collection.health.error?.cause === fault)
        callbackReads.push([
          `health`,
          base(),
          publicIndexes(),
          independentRowsAndIndex(),
        ])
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

const registrationIndexTypes = [`BasicIndex`, `BTreeIndex`] as const
const registrationModes = [`immediate`, `held`, `truncate`] as const
const registrationOutcomes = [
  `publishes`,
  `outer fails`,
  `new index fails`,
] as const
type RegistrationCase = {
  name: string
  outer: (typeof registrationIndexTypes)[number]
  schedule: (typeof registrationModes)[number]
  ending: (typeof registrationOutcomes)[number]
  legacy: boolean
}

export const queuedRegistrationCases: ReadonlyArray<RegistrationCase> =
  registrationIndexTypes.flatMap((outer) => [
    ...registrationModes.flatMap((schedule) =>
      registrationOutcomes.map((ending) => ({
        name: `${outer} registers a built-in during ${schedule} application that ${ending}`,
        outer,
        schedule,
        ending,
        legacy: false,
      })),
    ),
    ...([`publishes`, `outer fails`] as const).map((ending) => ({
      name: `${outer} registers a legacy index during held application that ${ending}`,
      outer,
      schedule: `held` as const,
      ending,
      legacy: true,
    })),
  ])

export const queuedRegistrationArbitrary = fc.record({
  scenario: fc.constantFrom(...queuedRegistrationCases),
  key: fc.nat({ max: 20 }),
  next: fc.integer({ min: 3, max: 50 }),
})
export type QueuedRegistrationHistory = {
  scenario: RegistrationCase
  key: number
  next: number
}

export const queuedRegistrationLaw = `An index registered while an ordinary source write is being compared starts with the last published rows. It participates in the outer publication, or retains the prior rows if the write fails.`

// A Map of authored rows supplies each index view. The register callback
// precedes the outcome. An ordinary truncate still exposes its clear first.
export function modelQueuedRegistration({
  scenario: { schedule, ending },
  next,
}: QueuedRegistrationHistory): ReadonlyArray<Observation> {
  const prior = [
    [0, 0],
    [1, 2],
  ]
  const after = [[0, next], schedule === `truncate` ? [2, 1] : [1, 2]]
  const fails = ending !== `publishes`
  const index = (rows: ReadonlyArray<ReadonlyArray<number>>) => ({
    byValue: [0, 2, 1, next].map((value) =>
      rows.filter((row) => row[1] === value).map((row) => row[0]),
    ),
    order: [...rows]
      .sort((left, right) => left[1]! - right[1]!)
      .map((row) => row[0]),
    count: rows.length,
  })
  const snapshot = (rows: ReadonlyArray<ReadonlyArray<number>>) => ({
    rows,
    existing: index(rows),
    registered: index(rows),
  })
  return [
    ...(schedule === `held`
      ? [
          {
            checkpoint: `accepted write stays held`,
            value: { rows: prior, entered: false, accepted: true },
          },
        ]
      : []),
    ...(schedule === `truncate`
      ? [
          {
            checkpoint: `raw truncate callback`,
            value: { rows: [], existing: index(prior) },
          },
        ]
      : []),
    { checkpoint: `comparison calls createIndex`, value: true },
    { checkpoint: `index metadata published`, value: 2 },
    {
      checkpoint: `new index returns from registration`,
      value: { existing: index(prior), registered: index(prior) },
    },
    {
      checkpoint: fails ? `crash callback` : `row publication`,
      value: snapshot(fails ? prior : after),
    },
    {
      checkpoint: `outer application completes`,
      value: {
        ...snapshot(fails ? prior : after),
        status: fails ? `crashed` : `ready`,
        originalCause: fails,
        verdict: fails ? `original error` : `fulfilled`,
      },
    },
  ]
}

export async function driveQueuedRegistration(
  { scenario, key, next }: QueuedRegistrationHistory,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  type Row = { id: number; value: number }
  let sync!: Parameters<SyncConfig<Row, number>[`sync`]>[0]
  const collection = createCollection<Row, number>({
    getKey: (row) => row.id,
    sync: {
      rowUpdateMode: `full`,
      sync(methods) {
        sync = methods
        sync.begin()
        sync.write({ type: `insert`, value: { id: key, value: 0 } })
        sync.write({ type: `insert`, value: { id: key + 1, value: 2 } })
        sync.commit()
        sync.markReady()
      },
    },
  })
  const fault = new Error(`comparison rejected the source write`)
  const unexpectedlyPrepared = new Error(`legacy index entered a private plan`)
  class LegacyIndex extends BTreeIndex<number> {
    override preparePublication(): never {
      throw unexpectedlyPrepared
    }
  }
  await withCollectionCleanup(collection, async () => {
    await collection.preload()
    const OuterIndex = scenario.outer === `BasicIndex` ? BasicIndex : BTreeIndex
    const RegisteredIndex = scenario.legacy
      ? LegacyIndex
      : OuterIndex === BasicIndex
        ? BTreeIndex
        : BasicIndex
    const registration: { entered: boolean; index?: BaseIndex<number> } = {
      entered: false,
    }
    const index = (retained: BaseIndex<number> | undefined) =>
      retained && {
        byValue: [0, 2, 1, next].map((value) =>
          [...retained.equalityLookup(value)]
            .map((id) => id - key)
            .sort((a, b) => a - b),
        ),
        order: retained.takeFromStart(3).map((id) => id - key),
        count: retained.keyCount,
      }
    const rows = () =>
      [...collection.base.entries()].map(([id, row]) => [id - key, row.value])
    const existing = collection.createIndex((row) => row.value, {
      indexType: OuterIndex,
      options: {
        compareFn(left: number, right: number) {
          if ((left === next || right === next) && !registration.entered) {
            registration.entered = true
            observe(`comparison calls createIndex`, true)
            registration.index = collection.createIndex((row) => row.value, {
              indexType: RegisteredIndex,
              options: {
                compareFn(a: number, b: number) {
                  if (
                    scenario.ending === `new index fails` &&
                    (a === next || b === next)
                  )
                    throw fault
                  return a - b
                },
              },
            })
            observe(`new index returns from registration`, {
              existing: index(existing),
              registered: index(registration.index),
            })
            if (scenario.ending === `outer fails`) throw fault
          }
          return left - right
        },
      },
    })
    const snapshot = () => ({
      rows: rows(),
      existing: index(existing),
      registered: index(registration.index),
    })
    const stops = [
      collection.on(`index:added`, () =>
        observe(
          `index metadata published`,
          collection.getIndexMetadata().length,
        ),
      ),
      collection.on(`truncate`, () =>
        observe(`raw truncate callback`, {
          rows: rows(),
          existing: index(existing),
        }),
      ),
      collection.on(`status:crashed`, () =>
        observe(`crash callback`, snapshot()),
      ),
    ]
    const subscriber = collection.subscribeChanges(
      () => observe(`row publication`, snapshot()),
      { includeInitialState: false },
    )
    const gate = createDeferred<void>()
    const local = createTransaction({
      autoCommit: false,
      mutationFn: () => gate.promise,
    })
    let settling: Promise<unknown> | undefined
    if (scenario.schedule === `held`) {
      local.mutate(() =>
        collection.update(key, { optimistic: false }, (row) => {
          row.value = -1
        }),
      )
      settling = local.commit().catch((error: unknown) => {
        if (error !== fault) throw error
      })
    }
    let verdict = `missing`
    try {
      sync.begin()
      if (scenario.schedule === `truncate`) {
        sync.truncate({ markReady: false })
        sync.write({ type: `insert`, value: { id: key + 2, value: 1 } })
        sync.write({ type: `insert`, value: { id: key, value: next } })
      } else sync.write({ type: `update`, value: { id: key, value: next } })
      const receipt = sync.commit()
      if (scenario.schedule === `held`)
        observe(`accepted write stays held`, {
          rows: rows(),
          entered: registration.entered,
          accepted: whenSyncAccepted(receipt) === true,
        })
      gate.resolve()
      await receipt
      verdict = `fulfilled`
    } catch (error) {
      if (error !== fault) throw error
      verdict = `original error`
    } finally {
      gate.resolve()
      await settling
      subscriber.unsubscribe()
      for (const stop of stops) stop()
    }
    observe(`outer application completes`, {
      ...snapshot(),
      status: collection.status,
      originalCause: collection.health.error?.cause === fault,
      verdict,
    })
  })
}

export function reachedQueuedRegistration(
  { scenario }: QueuedRegistrationHistory,
  trace: ReadonlyArray<Observation>,
) {
  return trace.some(
    ({ checkpoint }) => checkpoint === `comparison calls createIndex`,
  )
    ? [scenario.name]
    : []
}

export function checkQueuedRegistration(
  _history: QueuedRegistrationHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReadonlyArray<Observation>,
): Verdict {
  for (
    let index = 0;
    index < Math.max(trace.length, expected.length);
    index++
  ) {
    const actual = trace[index]
    const want = expected[index]
    if (JSON.stringify(actual) === JSON.stringify(want)) continue
    return {
      kind: `violation`,
      law: queuedRegistrationLaw,
      checkpoint:
        want?.checkpoint ?? actual?.checkpoint ?? `registration transcript`,
      difference: `the newly registered index or its publication departed from the published rows`,
      values: { actual, expected: want },
    }
  }
  return { kind: `pass` }
}
