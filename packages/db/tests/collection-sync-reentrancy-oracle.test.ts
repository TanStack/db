/**
 * This oracle owns how a Collection's sync publication orders the sync work
 * that a `subscribeChanges` listener starts while a batch publishes, checked on
 * each batch's keys, the rows written to the synced base, and the commit
 * receipts. It owns `src/collection/sync.ts`.
 *
 * ```ts
 * begin(); write(row); commit()                         // → applies after the current batch closes and publishes once as the next batch, in staging order, when a listener calls it
 * begin(); write(row); commit(abortedSignal)            // → applies nothing, and its receipt rejects
 * begin(); write(row)                                   // → applies nothing while left open, and publishes when it commits
 * collection.onFirstReady(() => collection.insert(row)) // → publishes with the truncate batch after the Collection is ready, at the active intents over the replacement rows, when a truncate makes it ready
 * ```
 *
 * What does a sync listener see when it starts sync work during a publication?
 *
 * Contract: a publication is not reentrant. Work a listener commits while a
 * batch publishes queues behind that batch. It applies after the batch closes,
 * in staging order, and publishes once as the next batch. A commit whose signal
 * is already aborted cancels only that open, last transaction and rejects its
 * receipt. A transaction the listener leaves open stays queued, applies
 * nothing, and publishes when it commits. Layout marks, truncates, and errors
 * raised by a listener follow the same queue order.
 *
 * Model: for the generated listener histories, the expected applied keys and
 * batches come from the scenario alone. The outer key publishes first. The
 * keys of the committed actions follow as one batch, in action order. The
 * open key, if any, publishes alone after its commit. Every aborted action
 * rejects and applies nothing. The grammar places up to two commit or abort
 * actions before and after an optional open transaction. A bounded loop
 * enumerates every such history; the fixed and random seeds sample the same
 * grammar.
 *
 * Production path and observation: public sync `begin`, `write`, and
 * `commit`, and `subscribeChanges`. The driver records the keys written to the
 * synced base, each batch's keys, the listener nesting depth, and receipt
 * outcomes. It compares them after the outer commit returns and after the
 * receipts settle.
 *
 * Limits: the fixed examples cover layout marks, truncates, listener errors, and
 * subset release. The generated grammar covers only listener commits, aborts,
 * and one open transaction. Optimistic settlement belongs to
 * `optimistic-history-oracle.ts`.
 */
import { fc } from '@fast-check/vitest'
import { describe, expect, vi } from 'vitest'
import { createCollection } from '../src/collection/index.js'
import { createLiveQueryCollection, eq } from '../src/query/index.js'
import { createDeferred } from '../src/deferred.js'
import { oracleProperty, pass, violation } from './oracle-config.js'
import {
  forwardAssertionJudgment,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from './oracle-assertion-adapter.js'
import { flushPromises } from './utils.js'
import {
  createSyncHarness,
  stageInsert,
} from './collection-sync-reentrancy-support.js'
import {
  describeIntent,
  overlay,
  readyCases,
  replacement,
  sourceBefore,
  sourceValues,
  throwingReadyCases,
} from './collection-sync-reentrancy-ready-grammar-oracle.js'
import type { Row, SyncOps } from './collection-sync-reentrancy-support.js'
import type {
  ReadyCase,
  ReadyIntent,
} from './collection-sync-reentrancy-ready-grammar-oracle.js'
import type { Observation, Verdict } from './oracle-config.js'

type ListenerAction = `commit` | `abort`

type ListenerScenario = {
  beforeOpen: ReadonlyArray<ListenerAction>
  leaveOpen: boolean
  afterOpen: ReadonlyArray<ListenerAction>
}

const listenerActionArbitrary = fc.constantFrom<ListenerAction>(
  `commit`,
  `abort`,
)

const listenerScenarioArbitrary: fc.Arbitrary<ListenerScenario> = fc.record({
  beforeOpen: fc.array(listenerActionArbitrary, { maxLength: 2 }),
  leaveOpen: fc.boolean(),
  afterOpen: fc.array(listenerActionArbitrary, { maxLength: 2 }),
})

function enumerateActions(maxLength: number): Array<Array<ListenerAction>> {
  const histories: Array<Array<ListenerAction>> = [[]]
  for (let length = 1; length <= maxLength; length++) {
    const previous = histories.filter(
      (history) => history.length === length - 1,
    )
    histories.push(
      ...previous.flatMap((history) =>
        ([`commit`, `abort`] as const).map((action) => [...history, action]),
      ),
    )
  }
  return histories
}

const exhaustiveListenerScenarios: Array<ListenerScenario> = enumerateActions(
  2,
).flatMap((beforeOpen) =>
  enumerateActions(2).flatMap((afterOpen) =>
    [false, true].map((leaveOpen) => ({
      beforeOpen,
      leaveOpen,
      afterOpen,
    })),
  ),
)

let generatedHarnessId = 0

type ListenerObservation = {
  appliedKeys?: Array<number>
  batches?: Array<Array<number>>
  maxListenerDepth?: number
  committedReceipts?: number
  abortedReceipts?: Array<{ status: PromiseSettledResult<void>[`status`] }>
  lastBatch?: Array<number>
  pendingTransactions?: number
}
type ListenerModel = {
  committedKeys: Array<number>
  abortedCount: number
  openKey?: number
}

// Input positions, rather than production's transaction queue, determine the
// accepted keys. The optional open transaction reserves one key between groups.
function modelListenerScenario(scenario: ListenerScenario): ListenerModel {
  let nextKey = 2
  const committedKeys: Array<number> = []
  let abortedCount = 0
  const actions = (group: ReadonlyArray<ListenerAction>) => {
    for (const action of group) {
      const key = nextKey++
      if (action === `commit`) committedKeys.push(key)
      else abortedCount++
    }
  }
  actions(scenario.beforeOpen)
  const openKey = scenario.leaveOpen ? nextKey++ : undefined
  actions(scenario.afterOpen)
  return { committedKeys, abortedCount, openKey }
}

// These are the original assertions at their original publication and receipt
// cuts. The fixed enumeration and generated campaigns share this comparison.
function expectListenerCut(
  checkpoint: string,
  actual: ListenerObservation,
  expected: ListenerModel,
): void {
  const { committedKeys, abortedCount, openKey } = expected
  if (checkpoint === `outer publication`) {
    expect(actual.appliedKeys).toEqual([1, ...committedKeys])
    expect(actual.batches).toEqual([
      [1],
      ...(committedKeys.length > 0 ? [committedKeys] : []),
    ])
    expect(actual.maxListenerDepth).toBe(1)
  } else if (checkpoint === `receipt settlement`) {
    expect(actual.committedReceipts).toBe(committedKeys.length)
    expect(actual.abortedReceipts).toHaveLength(abortedCount)
    expect(
      actual.abortedReceipts!.every(({ status }) => status === `rejected`),
    ).toBe(true)
  } else if (checkpoint === `open publication`) {
    expect(actual.appliedKeys).toEqual([1, ...committedKeys, openKey])
    expect(actual.lastBatch).toEqual([openKey])
  } else expect(actual.pendingTransactions).toBe(0)
}

function checkListenerScenario(
  _scenario: ListenerScenario,
  observations: ReadonlyArray<Observation>,
  expected: ListenerModel,
): Verdict {
  for (const { checkpoint, value } of observations) {
    try {
      expectListenerCut(checkpoint, value as ListenerObservation, expected)
    } catch (error) {
      if (!(error instanceof Error) || error.name !== `AssertionError`)
        throw error
      return {
        kind: `violation`,
        checkpoint,
        difference: error.message,
        law: `reentrant drain`,
        cause: error,
      }
    }
  }
  const checkpoints = [
    `outer publication`,
    `receipt settlement`,
    ...(expected.openKey === undefined ? [] : [`open publication`]),
    `drained queue`,
  ]
  return observations.length === checkpoints.length &&
    observations.every((item, index) => item.checkpoint === checkpoints[index])
    ? pass
    : violation(
        `complete history`,
        `the listener history stopped before its final drain`,
      )
}

async function runListenerScenario(
  scenario: ListenerScenario,
  record?: (checkpoint: string, value: ListenerObservation) => void,
): Promise<void> {
  const expected = record ? undefined : modelListenerScenario(scenario)
  const observe =
    record ??
    ((checkpoint, value) => expectListenerCut(checkpoint, value, expected!))
  const harness = createSyncHarness(
    `generated-listener-sync-${generatedHarnessId++}`,
  )
  const { collection } = harness
  const appliedKeys: Array<number> = []
  const originalSet = collection._state.syncedData.set.bind(
    collection._state.syncedData,
  )
  vi.spyOn(collection._state.syncedData, `set`).mockImplementation(
    (key, value) => {
      appliedKeys.push(key)
      return originalSet(key, value)
    },
  )
  const batches: Array<Array<number>> = []
  const committedReceipts: Array<Promise<void>> = []
  const abortedReceipts: Array<PromiseSettledResult<void>> = []
  let openKey: number | undefined
  let nextKey = 2
  let listenerDepth = 0
  let maxListenerDepth = 0
  let ranActions = false

  const runAction = (action: ListenerAction) => {
    const key = nextKey++
    stageInsert(harness.sync, { id: key, value: action })
    if (action === `commit`) {
      const receipt = harness.sync.commit()
      if (receipt !== true) committedReceipts.push(receipt)
      return
    }

    const controller = new AbortController()
    controller.abort()
    const receipt = harness.sync.commit(controller.signal)
    if (receipt !== true) {
      void receipt.then(
        () => abortedReceipts.push({ status: `fulfilled`, value: undefined }),
        (reason) => abortedReceipts.push({ status: `rejected`, reason }),
      )
    }
  }

  const subscription = collection.subscribeChanges((changes) => {
    listenerDepth++
    maxListenerDepth = Math.max(maxListenerDepth, listenerDepth)
    batches.push(changes.map((change) => change.key))

    if (!ranActions && changes.some(({ key }) => key === 1)) {
      ranActions = true
      scenario.beforeOpen.forEach(runAction)
      if (scenario.leaveOpen) {
        openKey = nextKey++
        stageInsert(harness.sync, { id: openKey, value: `open` })
      }
      scenario.afterOpen.forEach(runAction)
    }

    listenerDepth--
  })

  try {
    stageInsert(harness.sync, { id: 1, value: `outer` })
    harness.sync.commit()

    // The listener's committed work applies after the outer batch closes and
    // publishes as one batch; listener delivery never nests.

    observe(`outer publication`, {
      appliedKeys: [...appliedKeys],
      batches: batches.map((batch) => [...batch]),
      maxListenerDepth,
    })
    await Promise.all(committedReceipts)
    await flushPromises()
    observe(`receipt settlement`, {
      committedReceipts: committedReceipts.length,
      abortedReceipts: abortedReceipts.map(({ status }) => ({ status })),
    })

    if (openKey !== undefined) {
      harness.sync.commit()
      observe(`open publication`, {
        appliedKeys: [...appliedKeys],
        lastBatch: batches.at(-1)?.slice(),
      })
    }

    observe(`drained queue`, {
      pendingTransactions: collection._state.pendingSyncedTransactions.length,
    })
  } finally {
    subscription.unsubscribe()
    await collection.cleanup()
  }
}

describe(`sync publication reentrancy`, () => {
  // The original ready-callback case, unchanged: its comparisons stay at their
  // cuts, and the enumerated property below runs it once per case.
  async function runReadyTruncateCase(
    hookCase: ReadyCase & { throws?: boolean },
  ): Promise<void> {
    const { hook, prior, callback, subscriber } = hookCase
    const persistence = createDeferred<void>()
    let sync!: SyncOps
    const collection = createCollection<Row, number>({
      id: `truncate-ready-${hook}-${describeIntent(prior)}-${describeIntent(callback)}-${subscriber}`,
      getKey: (row) => row.id,
      startSync: true,
      sync: {
        sync: (ops) => {
          sync = ops
          ops.begin()
          for (const [id, value] of sourceBefore)
            ops.write({ type: `insert`, value: { id, value } })
          ops.commit()
        },
      },
      onInsert: () => persistence.promise,
      onUpdate: () => persistence.promise,
      onDelete: () => persistence.promise,
    })
    const requests: Array<{ when: (state: 'settled') => Promise<unknown> }> = []
    const apply = (intent: ReadyIntent) => {
      requests.push(
        intent.type === `delete`
          ? collection.delete(intent.key)
          : intent.type === `insert`
            ? collection.insert({ id: intent.key, value: intent.value })
            : collection.update(intent.key, (draft) => {
                draft.value = intent.value
              }),
      )
    }
    await flushPromises()
    const keeps = (value: string) =>
      subscriber !== `filtered` || value === `one`
    // A subscriber without initial state starts from the rows it can see.
    const mirror = new Map<number, string>(
      subscriber === `initial`
        ? []
        : [...collection.state]
            .map(([key, row]) => [key, row.value] as const)
            .filter(([, value]) => keeps(value)),
    )
    const violations: Array<string> = []
    let truncating = false
    const subscription = collection.subscribeChanges(
      (changes) => {
        if (truncating && collection.status !== `ready`)
          violations.push(`delivered while ${collection.status}`)
        for (const change of changes) {
          if (mirror.has(change.key) === (change.type === `insert`))
            violations.push(`${change.type} ${change.key}`)
          if (
            change.type !== `delete` &&
            sourceValues.has(change.value.value) &&
            prior?.key !== change.key &&
            (change.value.$hasPendingWrites ||
              change.value.$origin !== `remote`)
          )
            violations.push(`source row ${change.key} published as local`)
          if (change.type === `delete`) mirror.delete(change.key)
          else mirror.set(change.key, change.value.value)
        }
      },
      subscriber === `filtered`
        ? {
            includeInitialState: false,
            where: (row) => eq(row.value, `one`),
          }
        : { includeInitialState: subscriber === `initial` },
    )
    let callbackRan = false
    let callbackSubscription: { unsubscribe: () => void } | undefined
    const write = () => {
      if (callbackRan) return
      callbackRan = true
      apply(callback)
      const seen = new Set(collection.state.keys())
      callbackSubscription = collection.subscribeChanges(
        (changes) => {
          for (const change of changes) {
            if (seen.has(change.key) === (change.type === `insert`))
              violations.push(
                `callback subscriber ${change.type} ${change.key}`,
              )
            if (change.type === `delete`) seen.delete(change.key)
            else seen.add(change.key)
          }
        },
        { includeInitialState: false },
      )
    }
    const live = createLiveQueryCollection((q) => q.from({ row: collection }))
    let liveAtReady: Array<readonly [number, string]> | undefined
    live.onFirstReady(() => {
      liveAtReady = [...live.state]
        .map(([key, row]) => [key as number, row.value] as const)
        .sort(([a], [b]) => a - b)
    })
    void live.preload()
    // A throwing `onFirstReady` effect still rethrows through the commit: a
    // ready effect runs before Collection readiness, so the caller learns
    // its failure. A throwing `status:change` listener is reported uncaught,
    // as any emitter listener is. Only a change subscriber's throw changes
    // nothing for anyone (issue #2602). Each hook's write landed first.
    const readyFailure = new Error(`ready callback failed`)
    const queueMicrotask = globalThis.queueMicrotask.bind(globalThis)
    const uncaught: Array<unknown> = []
    globalThis.queueMicrotask = (task) =>
      queueMicrotask(() => {
        try {
          task()
        } catch (error) {
          uncaught.push(error)
        }
      })
    const ready = () => {
      write()
      if (hookCase.throws) throw readyFailure
    }
    if (hook === `onFirstReady`) collection.onFirstReady(ready)
    else
      collection.on(`status:change`, ({ status }) => {
        if (status === `ready`) ready()
      })

    try {
      let parkedReceipt: { settled: boolean } | undefined
      if (prior) {
        apply(prior)
        // The prior optimistic request holds the source, so an earlier
        // sync write's receipt parks behind it. The truncate must settle
        // that parked receipt even when a ready callback or subscriber
        // throws.
        sync.begin()
        sync.write({ type: `insert`, value: { id: 5, value: `parked` } })
        const receipt = sync.commit()
        if (receipt !== true) {
          parkedReceipt = { settled: false }
          void (receipt as Promise<unknown>).then(
            () => {
              parkedReceipt!.settled = true
            },
            () => {
              parkedReceipt!.settled = true
            },
          )
        }
      }
      expect(
        [...collection.state].map(([key, row]) => [key, row.value]),
      ).toEqual([...overlay(sourceBefore, [prior])])

      sync.begin()
      sync.truncate()
      for (const [id, value] of replacement)
        sync.write({ type: `insert`, value: { id, value } })
      truncating = true
      let commitError: unknown
      let committed: boolean | undefined
      try {
        committed = sync.commit() === true
      } catch (error) {
        commitError = error
      }
      globalThis.queueMicrotask = queueMicrotask
      if (hookCase.throws && hook === `onFirstReady`)
        expect(commitError).toBe(readyFailure)
      else if (hookCase.throws) {
        // A status listener's throw is reported uncaught; the commit is
        // untouched.
        expect(committed).toBe(true)
      } else expect(committed).toBe(true)

      expect(callbackRan).toBe(true)
      await flushPromises()
      if (parkedReceipt) expect(parkedReceipt.settled).toBe(true)
      // Only the status listener's throw reports uncaught; every other
      // case - including the rethrowing onFirstReady effect - reports
      // nothing.
      if (hookCase.throws)
        expect(uncaught).toEqual(hook === `status:change` ? [readyFailure] : [])
      expect(violations).toEqual([])
      const expected = [...overlay(replacement, [prior, callback])].sort(
        ([a], [b]) => a - b,
      )
      const replaced = [...overlay(replacement, [prior])].sort(
        ([a], [b]) => a - b,
      )
      expect([replaced, expected]).toContainEqual(liveAtReady)
      expect([...mirror].sort(([a], [b]) => a - b)).toEqual(
        expected.filter(([, value]) => keeps(value)),
      )
      expect(
        [...collection.state]
          .map(([key, row]) => [key, row.value] as const)
          .sort(([a], [b]) => a - b),
      ).toEqual(expected)
    } finally {
      globalThis.queueMicrotask = queueMicrotask
      subscription.unsubscribe()
      callbackSubscription?.unsubscribe()
      await live.cleanup()
      persistence.resolve()
      await Promise.all(
        requests.map((request) =>
          request.when(`settled`).catch(() => undefined),
        ),
      )
      await collection.cleanup()
    }
  }

  oracleProperty<(typeof readyCases)[number], Verdict>({
    id: `collection-sync.ready-truncate`,
    law: {
      statement: `A ready callback that writes during a truncate publishes, with the truncate batch, valid messages for every subscriber after the Collection is ready, ending at the overlay of active intents on the replacement rows. A throwing ready callback still rethrows through the commit, with its write landed (a ready callback runs before readiness; only a change subscriber's throw is reported uncaught, issue #2602).`,
      authority: `Collection sync truncate and ready-callback contracts stated above; issue #2602`,
      limits: `The ${readyCases.length} enumerated hook, prior-request, callback-write, throwing-callback and subscriber cases over the fixed two-row source and replacement.`,
    },
    owns: [`src/collection/sync.ts`],
    histories: readyCases,
    label: ({ hook, callbackName, priorName, subscriber }) =>
      `publishes valid truncate messages when a ${hook} callback runs ${callbackName} after prior ${priorName} (${subscriber} subscriber, callback throws)`,
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `collection-sync.ready-truncate`,
        plan,
        observe,
        () => runReadyTruncateCase(plan),
      ),
    check: forwardAssertionJudgment,
  })
  // The same grammar with every ready callback throwing after its write:
  // an `onFirstReady` effect rethrows through the commit; a `status:change`
  // listener's throw is reported uncaught (issue #2602).
  oracleProperty<(typeof throwingReadyCases)[number], Verdict>({
    id: `collection-sync.ready-truncate-throw`,
    law: {
      statement: `A ready callback that writes during a truncate and then throws still publishes, with the truncate batch, valid messages for every subscriber after the Collection is ready, ending at the overlay of active intents on the replacement rows; an onFirstReady effect rethrows through the commit with its write landed, while a status:change listener's throw is reported uncaught and the commit returns normally.`,
      authority: `Collection sync truncate and ready-callback contracts stated above; issue #2602`,
      limits: `The ${throwingReadyCases.length} throwing-callback twins of the ready-truncate enumeration over the fixed two-row source and replacement.`,
    },
    owns: [`src/collection/sync.ts`],
    histories: throwingReadyCases,
    label: ({ hook, callbackName, priorName, subscriber }) =>
      `publishes valid truncate messages when a ${hook} callback runs ${callbackName} after prior ${priorName} (${subscriber} subscriber, callback throws)`,
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `collection-sync.ready-truncate-throw`,
        plan,
        observe,
        () => runReadyTruncateCase(plan),
      ),
    check: forwardAssertionJudgment,
  })

  oracleProperty({
    id: `collection-sync.reentrant-drain-bounded`,
    law: {
      statement: `Listener commits apply after the current publication, aborted commits apply nothing, and an open transaction publishes only after committing.`,
      authority: `Collection sync publication and aborted commit contracts stated above`,
      limits: `Every bounded listener history: up to two commit or abort actions on either side of one optional open transaction.`,
    },
    owns: [`src/collection/sync.ts`],
    histories: exhaustiveListenerScenarios,
    label: (scenario) =>
      `matches every bounded reentrant listener history: ${JSON.stringify(scenario)}`,
    model: modelListenerScenario,
    driver: (scenario, observe) => runListenerScenario(scenario, observe),
    check: checkListenerScenario,
  })

  oracleProperty({
    id: `collection-sync.reentrant-drain`,
    law: {
      statement: `Listener commits apply after the current publication, aborted commits apply nothing, and an open transaction publishes only after committing.`,
      authority: `Collection sync publication and aborted commit contracts stated above`,
      limits: `Up to two listener commit or abort actions on either side of one optional open transaction; fixed layout, truncate, error and subset cases remain supplemental.`,
    },
    // What this oracle owns: the gap report judges every function in
    // collection/sync.ts by this file's publication histories.
    owns: [`src/collection/sync.ts`],
    histories: {
      arbitrary: listenerScenarioArbitrary,
      runs: 30,
      fixedSeeds: [1774],
    },
    model: modelListenerScenario,
    driver: (scenario, observe) => runListenerScenario(scenario, observe),
    check: checkListenerScenario,
  })
})
