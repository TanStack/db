import { setImmediate as flush } from 'node:timers/promises'
import { fc } from '@fast-check/vitest'
import { describe, vi } from 'vitest'
import { createCollection } from '../src/collection/index.js'
import { createDeferred } from '../src/deferred.js'
import { BTreeIndex } from '../src/indexes/btree-index.js'
import { Func, PropRef, Value } from '../src/query/ir.js'
import { gt } from '../src/query/builder/functions.js'
import { where } from './collection-subscription-reentrancy-fixture.js'
import { reentrantSnapshotHistories } from './collection-subscription-lifecycle-grammar-oracle.js'
import { oracleProperty, pass, violation } from './oracle-config.js'
import { evaluateReferenceExpression } from './reference-expression-oracle.js'
import { captureMicrotaskErrors, createOnDemandCollection } from './utils.js'
import {
  startOutcomes,
  startReentries,
} from './collection-subscription-lifecycle-cell-support.js'
import type { OrderBy } from '../src/query/ir.js'
import type {
  LoadSubsetOptions,
  SubscriptionLoadSubsetErrorEvent,
  SyncConfig,
} from '../src/types.js'
import type { Observation } from './oracle-property.js'
import type {
  StartOutcome,
  StartReentry,
} from './collection-subscription-lifecycle-cell-support.js'

/**
 * # Which snapshot work survives callback reentry?
 *
 * The lifecycle grammar owns logical demand and physical acquisition. This
 * bounded companion crosses the callback that interrupts a direct snapshot
 * with the ownership action it performs. Once that action retires the demand
 * or subscription, the request returns false and publishes no local snapshot.
 * An accepted physical acquisition is released once. An optimized read whose
 * fallback callback retires the demand must not start the fallback read.
 *
 * The driver uses the real Collection subscription and observes its return
 * or throw, row publications, acquisition releases, and snapshot reads at
 * the synchronous return checkpoint. Replay and asynchronous settlement have
 * separate primary owners in the lifecycle and replay oracles.
 */

type SnapshotReentry = (typeof reentrantSnapshotHistories)[number]
const snapshotReentryLaw = `Once a callback that interrupts a direct snapshot retires its demand or subscription, the request returns false, publishes no local snapshot, releases an accepted acquisition once, and starts no fallback read.`

// The ownership law fixes what a direct snapshot publishes and releases when
// its callback retires the demand. The phase decides whether the callback
// runs before the result hook, and whether the optimized read is reached.
function modelSnapshotReentry({ phase, action }: SnapshotReentry) {
  return {
    outcome: { returned: false },
    reentries: 1,
    resultHooks: phase === `loadSubset` ? 0 : 1,
    publications: [],
    loads: 1,
    releasedAcquisitions: action.includes(`cleanup`) ? [] : [0],
    aborted: true,
    reads:
      phase === `loadSubset` ||
      phase === `onLoadSubsetResult` ||
      phase === `statusLoadingSubset`
        ? 0
        : 1,
  }
}

async function runSnapshotReentry(
  { phase, action }: SnapshotReentry,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  let reentries = 0
  let armSnapshotReentry = false
  const threshold = {
    [Symbol.toPrimitive]: () => {
      if (armSnapshotReentry) {
        armSnapshotReentry = false
        reentries++
        if (action === `release`) subscription.releaseSnapshot(requestedWhere)
        else subscription.unsubscribe()
      }
      return `a`
    },
  }
  const requestedWhere =
    phase === `snapshotEvaluation`
      ? gt(new PropRef([`id`]), new Value(threshold))
      : where()
  const loads: Array<LoadSubsetOptions> = []
  const unloads: Array<LoadSubsetOptions> = []
  const publications: Array<ReadonlyArray<string>> = []
  let resultHooks = 0
  let cleanup: Promise<void> | undefined
  const transport = createDeferred<void>()
  const collection = createCollection<{ id: string }>({
    id: `snapshot-reentry-${phase}-${action}`,
    getKey: ({ id }) => id,
    syncMode: `on-demand`,
    sync: {
      sync: (operations) => {
        operations.begin()
        operations.write({ type: `insert`, value: { id: `row` } })
        operations.commit()
        operations.markReady()
        return {
          loadSubset: (options) => {
            loads.push(options)
            if (phase === `loadSubset`) {
              reentries++
              if (action === `release`)
                subscription.releaseSnapshot(requestedWhere)
              else if (action === `unsubscribe`) subscription.unsubscribe()
              else {
                if (action === `unsubscribe and cleanup`)
                  subscription.unsubscribe()
                cleanup = collection.cleanup()
              }
            }
            return phase === `statusLoadingSubset` ? transport.promise : true
          },
          unloadSubset: (options) => unloads.push(options),
        }
      },
    },
  })
  const subscription = collection.subscribeChanges(
    (changes) => publications.push(changes.map(({ value }) => value.id)),
    { includeInitialState: false },
  )
  if (phase === `statusLoadingSubset`) {
    subscription.on(`status:loadingSubset`, () => {
      reentries++
      if (action === `release`) subscription.releaseSnapshot(requestedWhere)
      else subscription.unsubscribe()
    })
  }
  const reads = vi.spyOn(collection, `currentStateAsChanges`)
  armSnapshotReentry = phase === `snapshotEvaluation`

  try {
    let outcome: { returned: boolean } | { threw: unknown }
    try {
      const accepted = subscription.requestSnapshot({
        where: requestedWhere,
        onLoadSubsetResult: (_result, _options, release) => {
          resultHooks++
          if (phase !== `onLoadSubsetResult`) return
          reentries++
          if (action === `release`) release()
          else subscription.unsubscribe()
        },
        ...(phase === `onUnoptimized`
          ? {
              onUnoptimized: () => {
                reentries++
                if (action === `release`)
                  subscription.releaseSnapshot(requestedWhere)
                else subscription.unsubscribe()
              },
            }
          : {}),
      })
      outcome = { returned: accepted }
    } catch (error) {
      outcome = { threw: String(error) }
    }

    observe(`snapshot return`, {
      outcome,
      reentries,
      resultHooks,
      publications,
      loads: loads.length,
      releasedAcquisitions: unloads.map((options) => loads.indexOf(options)),
      aborted: loads[0]?.signal?.aborted,
      reads: reads.mock.calls.length,
    })
  } finally {
    transport.resolve()
    reads.mockRestore()
    subscription.unsubscribe()
    await cleanup
    await collection.cleanup()
  }
}

describe(`Collection subscription callback reentry oracle`, () => {
  oracleProperty({
    id: `subscription-reentrancy.direct-snapshot`,
    law: {
      statement: snapshotReentryLaw,
      authority: `The subscription ownership law stated above`,
      limits: `The bounded reentrant phases and demand-retiring actions of reentrantSnapshotHistories, observed at the synchronous return checkpoint.`,
    },
    // What this oracle owns: the gap report judges the snapshot request and its
    // release on a subscription, in subscription.ts, by this file's tests, when a
    // callback reenters with a demand-retiring action.
    owns: [`src/collection/subscription.ts`],
    histories: reentrantSnapshotHistories,
    label: ({ phase, action }) =>
      `stops a direct snapshot after ${phase} calls ${action}`,
    model: modelSnapshotReentry,
    driver: runSnapshotReentry,
    check(_history, trace, expected) {
      const actual = trace.find(
        ({ checkpoint }) => checkpoint === `snapshot return`,
      )?.value
      return JSON.stringify(actual) === JSON.stringify(expected)
        ? pass
        : violation(
            `snapshot return`,
            `The interrupted snapshot did not return and retire as required.`,
            snapshotReentryLaw,
            { expected, actual },
          )
    },
  })
})

/**
 * A callback may start truncate replay during direct snapshot admission.
 * The canceled transport then owns no readiness. Model only the
 * two legal cuts: replacement held, and replacement published while the
 * canceled transport still has not settled.
 */
const replayCallbacks = [
  `status:change`,
  `status:loadingSubset`,
  `load result`,
] as const
type StatusReplayHistory = {
  callback: (typeof replayCallbacks)[number]
  id: number
  obsoleteRejects: boolean
}
const statusReplayLaw = `A replay started during snapshot admission publishes before it reports ready, even while its canceled acquisition remains unsettled. Later cancellation settlement cannot change the subscription or process an obsolete request error.`

oracleProperty({
  id: `subscription-reentrancy.status-replay`,
  law: {
    statement: statusReplayLaw,
    authority: `Live-query ARCHITECTURE.md, Replay participants and failure, and law 16.`,
    limits: `One direct snapshot, one keyed replay and one controlled asynchronous response. Truncate starts from a load result or either loading status notification.`,
  },
  owns: [
    `src/collection/subscription.ts#CollectionSubscription.observeLoadSubsetResult`,
    `src/collection/subscription.ts#CollectionSubscription.requestSnapshot`,
  ],
  histories: {
    arbitrary: fc.record({
      callback: fc.constantFrom(...replayCallbacks),
      id: fc.integer({ min: 1, max: 100 }),
      obsoleteRejects: fc.boolean(),
    }),
    runs: 8,
    fixedSeeds: [2326],
    states: replayCallbacks,
    constructed: replayCallbacks.map((callback) => ({
      name: callback,
      enters: [callback],
      build: (history: StatusReplayHistory) => ({ ...history, callback }),
    })),
  },
  resolve: (history) => history,
  model({ id }) {
    const settled = {
      status: `ready`,
      replay: `fulfilled`,
      delivered: [id],
      visibleAtReady: [[id]],
      canceledTransport: `held`,
      requestError: false,
      describedRejection: false,
    }
    return {
      held: {
        status: `loadingSubset`,
        replay: `pending`,
        delivered: [],
        visibleAtReady: [],
        canceledTransport: `held`,
        requestError: false,
        describedRejection: false,
      },
      settled,
      obsolete: { ...settled, canceledTransport: `settled` },
    }
  },
  async driver({ callback, id, obsoleteRejects }, observe) {
    const obsolete = createDeferred<void>()
    const replacement = createDeferred<void>()
    const authoredRows = [{ id }, { id: id + 1 }]
    type Row = (typeof authoredRows)[number]
    const requests: Array<{ keys: Array<number>; signal?: AbortSignal }> = []
    let sync!: Parameters<SyncConfig<Row, number>[`sync`]>[0]
    const source = createCollection<Row, number>({
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      sync: {
        sync(operations) {
          sync = operations
          operations.markReady()
          return {
            async loadSubset({ where: predicate, signal }) {
              const rows = authoredRows.filter(
                (row) =>
                  predicate === undefined ||
                  evaluateReferenceExpression(predicate, row) === true,
              )
              requests.push({ keys: rows.map((row) => row.id), signal })
              if (requests.length === 1) {
                await obsolete.promise
                return
              }
              await replacement.promise
              if (signal?.aborted) return
              operations.begin()
              for (const value of rows)
                operations.write({ type: `insert`, value })
              await operations.commit()
            },
          }
        },
      },
    })
    const delivered = new Set<number>()
    const subscription = source.subscribeChanges(
      (changes) => {
        for (const change of changes) {
          if (change.type === `delete`) delivered.delete(change.key)
          else delivered.add(change.key)
        }
      },
      { includeInitialState: false },
    )
    const visibleAtReady: Array<Array<number>> = []
    const stopReady = subscription.on(`status:ready`, () =>
      visibleAtReady.push([...delivered]),
    )
    let truncateReceipt: true | Promise<void> | undefined
    let describedRejection = false
    let admitting = true
    const reentry = { observed: false }
    const truncate = () => {
      if (reentry.observed || !admitting) return
      reentry.observed = true
      sync.begin()
      sync.truncate()
      truncateReceipt = sync.commit()
    }
    const stop =
      callback === `status:change`
        ? subscription.on(callback, ({ status }) => {
            if (status === `loadingSubset`) truncate()
          })
        : callback === `status:loadingSubset`
          ? subscription.on(callback, truncate)
          : undefined
    try {
      subscription.requestSnapshot({
        where: new Func(`eq`, [new PropRef([`id`]), new Value(id)]),
        onLoadSubsetResult: callback === `load result` ? truncate : undefined,
      })
      admitting = false
      await truncateReceipt
      const completion = subscription.pendingTruncateReplacement
      let replay = completion ? `pending` : `absent`
      void completion?.then(
        () => (replay = `fulfilled`),
        () => (replay = `rejected`),
      )
      if (
        reentry.observed &&
        completion &&
        requests.length === 2 &&
        requests[0]?.signal?.aborted === true &&
        requests[1]?.signal?.aborted === false &&
        requests.every(({ keys }) => keys.join() === String(id))
      )
        observe(`reach`, callback)
      const snapshot = () => ({
        status: subscription.status,
        replay,
        delivered: [...delivered],
        visibleAtReady: [...visibleAtReady],
        canceledTransport: obsolete.isPending() ? `held` : `settled`,
        requestError: subscription.lastError !== undefined,
        describedRejection,
      })
      observe(`held`, snapshot())
      replacement.resolve()
      await flush()
      observe(`settled`, snapshot())
      if (obsoleteRejects) {
        obsolete.reject({
          toString() {
            describedRejection = true
            return `canceled transport rejected`
          },
        })
      } else obsolete.resolve()
      await flush()
      observe(`obsolete`, snapshot())
    } finally {
      stop?.()
      stopReady()
      subscription.unsubscribe()
      replacement.resolve()
      obsolete.resolve()
      await source.cleanup()
    }
  },
  check({ callback }, trace, expected) {
    for (const checkpoint of [`held`, `settled`, `obsolete`] as const) {
      const actual = trace.find(
        (event) => event.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(expected[checkpoint]))
        return violation(
          checkpoint,
          `Replay retained a different publication or subscription status.`,
          statusReplayLaw,
          {
            actual,
            expected: expected[checkpoint],
          },
        )
    }
    return trace.some(
      (event) => event.checkpoint === `reach` && event.value === callback,
    )
      ? pass
      : violation(
          `snapshot callback`,
          `The callback did not replace the canceled acquisition while admitting it.`,
          statusReplayLaw,
        )
  },
  calibrations: replayCallbacks.map((callback) => ({
    name: `rejects missing ${callback} replay reentry`,
    law: statusReplayLaw,
    history: { constructed: callback },
    corrupt: (trace) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/**
 * Cleanup ends the sync run before its adapter teardown. When a direct
 * request's result callback starts cleanup, its still-held acquisition
 * cannot start subscription loading or decide a subsequent rejection.
 */
const snapshotRequests = [`snapshot`, `limited snapshot`] as const
type SnapshotCleanupHistory = {
  request: (typeof snapshotRequests)[number]
  id: number
  rejects: boolean
}
const snapshotCleanupLaw = `Cleanup from a snapshot result callback retires that acquisition before it can change subscription readiness or report an error.`

oracleProperty({
  id: `subscription-reentrancy.cleanup-on-load-result`,
  law: {
    statement: snapshotCleanupLaw,
    authority: `The glossary’s sync run and cleanup start terms and Live-query ARCHITECTURE.md, Atomic window publication.`,
    limits: `One direct on-demand subscription and one controlled acquisition. The result callback starts cleanup before returning.`,
  },
  owns: [
    `src/collection/subscription.ts#CollectionSubscription.requestSnapshot`,
    `src/collection/subscription.ts#CollectionSubscription.requestLimitedSnapshot`,
    `src/collection/subscription.ts#CollectionSubscription.observeLoadSubsetResult`,
  ],
  histories: {
    arbitrary: fc.record({
      request: fc.constantFrom(...snapshotRequests),
      id: fc.integer({ min: 1, max: 100 }),
      rejects: fc.boolean(),
    }),
    runs: 8,
    fixedSeeds: [2326],
    states: snapshotRequests,
    constructed: snapshotRequests.map((request) => ({
      name: request,
      enters: [request],
      build: (history: SnapshotCleanupHistory) => ({ ...history, request }),
    })),
  },
  resolve: (history) => history,
  model() {
    const ready = { status: `ready`, transitions: [], errors: [] }
    return { returned: ready, retired: ready }
  },
  async driver({ request, id, rejects }, observe) {
    const transport = createDeferred<void>()
    const requests: Array<LoadSubsetOptions> = []
    const source = createCollection<{ id: number }>({
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      sync: {
        sync({ markReady }) {
          markReady()
          return {
            loadSubset(options) {
              requests.push(options)
              return transport.promise
            },
          }
        },
      },
    })
    const index = source.createIndex((row) => row.id, { indexType: BTreeIndex })
    const requestedWhere = new Func(`eq`, [new PropRef([`id`]), new Value(id)])
    const subscription = source.subscribeChanges(() => {}, {
      includeInitialState: false,
      whereExpression: requestedWhere,
    })
    const transitions: Array<string> = []
    const errors: Array<string> = []
    subscription.on(`status:change`, ({ status }) => transitions.push(status))
    subscription.on(`loadSubset:error`, ({ error }) =>
      errors.push(String(error)),
    )
    const observation = () => ({
      status: subscription.status,
      transitions: [...transitions],
      errors: [...errors],
    })
    let cleanup: Promise<void> | undefined
    const onLoadSubsetResult = () => {
      cleanup = source.cleanup()
    }
    try {
      if (request === `snapshot`) {
        subscription.requestSnapshot({
          where: requestedWhere,
          onLoadSubsetResult,
        })
      } else {
        subscription.setOrderByIndex(index)
        const orderBy: OrderBy = [
          {
            expression: new PropRef([`id`]),
            compareOptions: {
              direction: `asc`,
              nulls: `last`,
              stringSort: `lexical`,
            },
          },
        ]
        subscription.requestLimitedSnapshot({
          orderBy,
          limit: 1,
          onLoadSubsetResult,
        })
      }
      if (
        cleanup &&
        requests.length === 1 &&
        requests[0]?.signal?.aborted &&
        transport.isPending()
      ) {
        observe(`reach`, request)
      }
      observe(`returned`, observation())
      await cleanup
      if (rejects) transport.reject(new Error(`obsolete acquisition ${id}`))
      else transport.resolve()
      await flush()
      observe(`retired`, observation())
    } finally {
      subscription.unsubscribe()
      transport.resolve()
      await source.cleanup()
    }
  },
  check({ request }, trace, expected) {
    if (
      !trace.some(
        ({ checkpoint, value }) => checkpoint === `reach` && value === request,
      )
    ) {
      return violation(
        `cleanup admission`,
        `The result callback did not retire a held acquisition.`,
        snapshotCleanupLaw,
      )
    }
    for (const checkpoint of [`returned`, `retired`] as const) {
      const actual = trace.find(
        (event) => event.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(expected[checkpoint])) {
        return violation(
          checkpoint,
          `The retired acquisition changed subscription readiness or errors.`,
          snapshotCleanupLaw,
          { expected: expected[checkpoint], actual },
        )
      }
    }
    return pass
  },
})

/**
 * Resumption announces loading before acquiring a deferred demand. That status
 * callback is an ownership boundary too: retiring the subscription, source run,
 * or demand there starts no adapter work. The retained control starts one load
 * and settles its parked caller only when that load completes. We observe no
 * status label after unsubscription; ownership and caller settlement are the
 * independent lifecycle law.
 */
const restartedSetupActions = [
  `retain`,
  `unsubscribe`,
  `cleanup`,
  `release`,
] as const
type RestartedSetupHistory = {
  action: (typeof restartedSetupActions)[number]
  id: number
}
const restartedSetupLaw = `A demand retired during resumption's loading callback starts no acquisition and rejects its parked caller as aborted; retained demand waits for its acquisition.`
const restartedSetupReachLaw = `Every construction enters its selected resumption callback.`
const requiredRestartedSetup = new WeakMap<
  RestartedSetupHistory,
  RestartedSetupHistory[`action`]
>()
const restartedSetupConstructions = restartedSetupActions.map((action) => ({
  name: action,
  enters: [action],
  build(sample: RestartedSetupHistory) {
    const history = { ...sample, action }
    requiredRestartedSetup.set(history, action)
    return history
  },
}))
oracleProperty({
  id: `subscription-reentrancy.restarted-setup`,
  law: {
    statement: restartedSetupLaw,
    authority: `The shared lifecycle grammar's demand retirement, acquisition ownership, and parked-caller laws; the callback ownership law above.`,
    limits: `One deferred filtered demand on a ready on-demand source. A single loading callback retains it or synchronously retires its subscription, run, or demand. No provider writes or query readiness judgment.`,
  },
  owns: [
    `src/collection/subscription.ts#CollectionSubscription.restartDetachedDemands`,
    `src/collection/subscription.ts#CollectionSubscription.startTruncateReplayDemand`,
  ],
  histories: {
    arbitrary: fc.record({
      action: fc.constantFrom(...restartedSetupActions),
      id: fc.integer({ min: -10, max: 10 }),
    }),
    runs: 12,
    fixedSeeds: [20261201],
    states: restartedSetupActions,
    constructed: restartedSetupConstructions,
  },
  resolve: (history) => ({
    ...history,
    requiredAction: requiredRestartedSetup.get(history) ?? history.action,
  }),
  model({ action }) {
    const retained = action === `retain`
    return {
      queued: {
        callbacks: 1,
        loads: retained ? 1 : 0,
        caller: retained ? `pending` : `AbortError`,
      },
      finished: {
        callbacks: 1,
        loads: retained ? 1 : 0,
        caller: retained ? `fulfilled` : `AbortError`,
      },
    }
  },
  async driver({ action, id }, observe) {
    const answer = createDeferred<void>()
    let loads = 0
    let callbacks = 0
    let caller = `pending`
    let cleanup: Promise<void> | undefined
    const source = createCollection<{ id: number }>({
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      sync: {
        sync({ markReady }) {
          markReady()
          return {
            loadSubset() {
              loads++
              return answer.promise
            },
          }
        },
      },
    })
    source.startSyncImmediate()
    const subscription = source.subscribeChanges(() => {}, {
      includeInitialState: false,
      deferAcquisition: true,
    })
    const requestedWhere = new Func(`eq`, [new PropRef([`id`]), new Value(id)])
    const accepted = subscription.requestSnapshot({
      where: requestedWhere,
      onLoadSubsetResult(result) {
        void Promise.resolve(result).then(
          () => {
            caller = `fulfilled`
          },
          (error: unknown) => {
            caller = error instanceof Error ? error.name : `other rejection`
          },
        )
      },
    })
    const stop = subscription.on(`status:loadingSubset`, () => {
      callbacks++
      if (action === `unsubscribe`) subscription.unsubscribe()
      else if (action === `cleanup`) cleanup = source.cleanup()
      else if (action === `release`)
        subscription.releaseSnapshot(requestedWhere)
    })
    const snapshot = () => ({ callbacks, loads, caller })
    try {
      subscription.resumeDeferredAcquisition()
      await flush()
      if (accepted && callbacks === 1 && answer.isPending())
        observe(`reach`, action)
      observe(`queued`, snapshot())
      answer.resolve()
      await flush()
      observe(`finished`, snapshot())
    } finally {
      stop()
      subscription.unsubscribe()
      answer.resolve()
      await cleanup
      await source.cleanup()
    }
  },
  check({ requiredAction }, trace, expected) {
    for (const [checkpoint, prediction] of Object.entries(expected)) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(prediction))
        return violation(
          checkpoint,
          `Resumption acquired retired demand or settled its caller incorrectly.`,
          restartedSetupLaw,
          { expected: prediction, actual },
        )
    }
    return trace.some(
      ({ checkpoint, value }) =>
        checkpoint === `reach` && value === requiredAction,
    )
      ? pass
      : violation(
          `restarted setup`,
          `The selected resumption callback was not reached.`,
          restartedSetupReachLaw,
        )
  },
  calibrations: restartedSetupConstructions.map(({ name }) => ({
    name: `${name}: rejects missing resumption callback`,
    law: restartedSetupReachLaw,
    history: { constructed: name },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/** A result callback can release the exact acquisition it was handed. Both
 * snapshot entry points must retire that lease before returning, including
 * an empty indexed snapshot whose provider response remains held. */
const resultReleaseLaw = `Releasing a snapshot from its result callback cancels and unloads its acquisition once and leaves no readiness participant.`
oracleProperty({
  id: `subscription-reentrancy.result-release`,
  law: {
    statement: resultReleaseLaw,
    authority: `The Collection subscription ownership law and Live-query ARCHITECTURE.md, Replay participants and failure.`,
    limits: `One empty on-demand Collection and one pending acquisition, with a direct or indexed limited snapshot and immediate release from its result callback.`,
  },
  owns: [
    `src/collection/subscription.ts#CollectionSubscription.requestSnapshot`,
    `src/collection/subscription.ts#CollectionSubscription.requestLimitedSnapshot`,
  ],
  histories: {
    arbitrary: fc.record({
      request: fc.constantFrom(...snapshotRequests),
      id: fc.integer({ min: 1, max: 100 }),
    }),
    runs: 8,
    fixedSeeds: [2326],
    states: snapshotRequests,
    constructed: snapshotRequests.map((request) => ({
      name: request,
      enters: [request],
      build: (history: { id: number }) => ({ ...history, request }),
    })),
  },
  model() {
    return {
      outcome: `returned`,
      callbacks: 1,
      acquisitions: 1,
      releases: [0],
      aborted: true,
      status: `ready`,
      publishedRows: 0,
    }
  },
  async driver({ request, id }, observe) {
    const answer = createDeferred<void>()
    const acquisitions: Array<LoadSubsetOptions> = []
    const releases: Array<LoadSubsetOptions> = []
    let publishedRows = 0
    let callbacks = 0
    const source = createCollection<{ id: number }>({
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      sync: {
        sync({ markReady }) {
          markReady()
          return {
            loadSubset(options) {
              acquisitions.push(options)
              return answer.promise
            },
            unloadSubset: (options) => {
              releases.push(options)
            },
          }
        },
      },
    })
    const index = source.createIndex((row) => row.id, { indexType: BTreeIndex })
    const subscription = source.subscribeChanges(
      (changes) => {
        publishedRows += changes.length
      },
      { includeInitialState: false },
    )
    const onLoadSubsetResult: NonNullable<
      Parameters<typeof subscription.requestSnapshot>[0]
    >[`onLoadSubsetResult`] = (_result, _options, release) => {
      callbacks++
      release()
    }
    try {
      let outcome = `returned`
      try {
        if (request === `snapshot`) {
          subscription.requestSnapshot({
            where: new Func(`eq`, [new PropRef([`id`]), new Value(id)]),
            onLoadSubsetResult,
          })
        } else {
          subscription.setOrderByIndex(index)
          subscription.requestLimitedSnapshot({
            orderBy: [
              {
                expression: new PropRef([`id`]),
                compareOptions: { direction: `asc`, nulls: `first` },
              },
            ],
            limit: 1,
            onLoadSubsetResult,
          })
        }
      } catch (error) {
        outcome = error instanceof Error ? error.name : `unexpected throw`
      }
      if (callbacks === 1 && acquisitions.length === 1 && answer.isPending())
        observe(`reach`, request)
      observe(`returned`, {
        outcome,
        callbacks,
        acquisitions: acquisitions.length,
        releases: releases.map((options) => acquisitions.indexOf(options)),
        aborted: acquisitions[0]?.signal?.aborted,
        status: subscription.status,
        publishedRows,
      })
    } finally {
      subscription.unsubscribe()
      answer.resolve()
      await source.cleanup()
    }
  },
  check({ request }, trace, expected) {
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `returned`,
    )?.value
    return JSON.stringify(actual) === JSON.stringify(expected) &&
      trace.some(
        ({ checkpoint, value }) => checkpoint === `reach` && value === request,
      )
      ? pass
      : violation(
          `returned`,
          `The released snapshot retained an acquisition or readiness.`,
          resultReleaseLaw,
          { expected, actual },
        )
  },
})

/**
 * A replay announces its completion to its consumer only while that setup is
 * current. Loading-status reentry can retire ownership or start a successor
 * first. A retained replay announces its actual pending completion. The
 * publication delegate sees its pending barrier before start. These callbacks
 * are the exported subscription collaborator contract, not a cursor model.
 * Cleanup may abandon the transaction's receipt with AbortError; both that
 * verdict and applied settlement retire the old run's announcement authority.
 * A sibling's held replay also holds this completion after its own acquisition
 * settles. Releasing that independent hold must then complete publication.
 * Fault injection makes the publication-completion collaborator throw. Its
 * exact failure must surface uncaught once, without revoking settled work.
 */
const replayAnnouncementActions = [
  `retain`,
  `unsubscribe`,
  `cleanup`,
  `cleanup without ready`,
  `release`,
  `successor`,
  `announcement starts successor`,
  `held sibling`,
  `completion throws`,
] as const
type ReplayAnnouncementHistory = {
  action: (typeof replayAnnouncementActions)[number]
  id: number
}
const replayAnnouncementLaw = `Only current replay setup announces its completion; publication start observes an established pending barrier, and the completion waits for current work. A throwing completion collaborator reports its exact failure uncaught once without revoking settlement.`
const replayAnnouncementReachLaw = `Each replay-announcement construction enters its selected loading callback.`
const requiredReplayAnnouncement = new WeakMap<
  ReplayAnnouncementHistory,
  ReplayAnnouncementHistory[`action`]
>()
const replayAnnouncementConstructions = replayAnnouncementActions.flatMap(
  (action) =>
    Array.from({ length: 5 }, (_, index) => ({
      name: index === 0 ? action : `${action}/${index}`,
      enters: [action],
      build(sample: ReplayAnnouncementHistory) {
        const history = { ...sample, action }
        requiredReplayAnnouncement.set(history, action)
        return history
      },
    })),
)
oracleProperty({
  id: `subscription-reentrancy.replay-announcement`,
  law: {
    statement: replayAnnouncementLaw,
    authority: `SubscribeChangesOptions.onTruncateReplayStart, truncateReplayPublication and SyncAppliedReceipt in src/types.ts; the shared lifecycle grammar's ownership law and ARCHITECTURE.md's replay publication barrier; utils/callbacks.ts's reportUncaught contract for callback breaches at an asynchronous event boundary.`,
    limits: `One acquired filtered demand. A loading-status callback retains it, retires the subscription, source run or demand, or starts one successor truncate. A replay-announcement callback can also start one successor. A controlled sibling completion can remain held after this acquisition settles. One fault-injected completion callback can throw. This observes the exported collaborator boundary, completion identity, uncaught failure identity and acquisition entry, not notification multiplicity, a real query graph or ordered cursor recovery.`,
  },
  owns: [
    `src/collection/subscription.ts#CollectionSubscription.handleTruncate`,
    `src/collection/subscription.ts#CollectionSubscription.settleTruncateReplay`,
  ],
  histories: {
    arbitrary: fc.record({
      action: fc.constantFrom(...replayAnnouncementActions),
      id: fc.integer({ min: -10, max: 10 }),
    }),
    runs: 12,
    fixedSeeds: [20261201],
    states: replayAnnouncementActions,
    constructed: replayAnnouncementConstructions,
  },
  resolve: (history) => ({
    ...history,
    requiredAction: requiredReplayAnnouncement.get(history) ?? history.action,
  }),
  model({ action }) {
    const retained =
      action === `retain` ||
      action.endsWith(`successor`) ||
      action === `held sibling` ||
      action === `completion throws`
    const common = {
      callbacks: 1,
      loads: retained ? 2 : 1,
      announced: retained,
      announcedCurrent: true,
      started: retained,
      startedPending: true,
      startedForTruncate: true,
    }
    return {
      commit: action.startsWith(`cleanup`)
        ? [`applied`, `AbortError`]
        : [`applied`],
      checkpoints: {
        held: {
          ...common,
          replay: retained ? `pending` : `absent`,
          reports: [],
        },
        ...(action === `held sibling`
          ? { ownSettled: { ...common, replay: `pending`, reports: [] } }
          : {}),
        finished: {
          ...common,
          replay: retained ? `fulfilled` : `absent`,
          reports: action === `completion throws` ? [true] : [],
        },
      },
    }
  },
  async driver({ action, id }, observe) {
    const gate = createDeferred<void>()
    const sibling = createDeferred<void>()
    const uncaught = captureMicrotaskErrors()
    const completionFailure = new Error(`Replay completion failed`)
    let siblingHeld = false
    let loads = 0
    let callbacks = 0
    let replay = `absent`
    let receiptOutcome = `not applied`
    let cleanup: Promise<void> | undefined
    let successorReceipt: true | Promise<void> | undefined
    const reentry = { announcedSuccessor: false }
    let truncate!: () => true | Promise<void>
    const announcements: Array<boolean> = []
    const starts: Array<{ retired: boolean; pending: boolean }> = []
    const source = createCollection<{ id: number }>({
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      sync: {
        sync({ begin, commit, markReady, truncate: clear }) {
          markReady()
          truncate = () => {
            siblingHeld = action === `held sibling`
            begin()
            clear({ markReady: action !== `cleanup without ready` })
            return commit()
          }
          return {
            loadSubset() {
              return ++loads === 1 ? true : gate.promise
            },
          }
        },
      },
    })
    const subscription = source.subscribeChanges(() => {}, {
      includeInitialState: false,
      onTruncateReplayStart(completion) {
        announcements.push(
          completion === subscription.pendingTruncateReplacement,
        )
        replay = `pending`
        void completion.then(
          () => {
            replay = `fulfilled`
          },
          () => {
            replay = `rejected`
          },
        )
        if (
          action === `announcement starts successor` &&
          !reentry.announcedSuccessor
        ) {
          reentry.announcedSuccessor = true
          successorReceipt = truncate()
        }
      },
      truncateReplayPublication: {
        start(retired) {
          starts.push({
            retired,
            pending: subscription.hasPendingTruncateReplacement,
          })
        },
        succeed() {
          if (action === `completion throws`) throw completionFailure
        },
        siblingReplays: () => (siblingHeld ? sibling.promise : undefined),
      },
    })
    const requestedWhere = new Func(`eq`, [new PropRef([`id`]), new Value(id)])
    subscription.requestSnapshot({ where: requestedWhere })
    const stop = subscription.on(`status:loadingSubset`, () => {
      callbacks++
      if (action === `unsubscribe`) subscription.unsubscribe()
      else if (action.startsWith(`cleanup`)) cleanup = source.cleanup()
      else if (action === `release`)
        subscription.releaseSnapshot(requestedWhere)
      else if (action === `successor`) successorReceipt = truncate()
    })
    const snapshot = () => ({
      commit: receiptOutcome,
      callbacks,
      loads,
      announced: announcements.length > 0,
      announcedCurrent: announcements.every(Boolean),
      started: starts.length > 0,
      startedPending: starts.every(({ pending }) => pending),
      startedForTruncate: starts.every(({ retired }) => !retired),
      replay,
      reports: uncaught.errors.map((error) => error === completionFailure),
    })
    try {
      try {
        await truncate()
        receiptOutcome = `applied`
      } catch (error) {
        receiptOutcome = error instanceof Error ? error.name : `other rejection`
      }
      await successorReceipt
      await flush()
      if (
        callbacks === 1 &&
        gate.isPending() &&
        (action !== `announcement starts successor` ||
          reentry.announcedSuccessor)
      )
        observe(`reach`, action)
      observe(`held`, snapshot())
      gate.resolve()
      await flush()
      if (action === `held sibling`) {
        observe(`ownSettled`, snapshot())
        siblingHeld = false
        sibling.resolve()
        await flush()
      }
      observe(`finished`, snapshot())
    } finally {
      uncaught.restore()
      stop()
      subscription.unsubscribe()
      gate.resolve()
      siblingHeld = false
      sibling.resolve()
      await cleanup
      await source.cleanup()
    }
  },
  check({ requiredAction }, trace, expected) {
    for (const [checkpoint, prediction] of Object.entries(
      expected.checkpoints,
    )) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      const { commit, ...observation } = (actual ?? {}) as Record<
        string,
        unknown
      >
      if (
        !expected.commit.some((permitted) => permitted === commit) ||
        JSON.stringify(observation) !== JSON.stringify(prediction)
      )
        return violation(
          checkpoint,
          `A replay announced obsolete setup or an incomplete publication barrier.`,
          replayAnnouncementLaw,
          { expected: prediction, actual },
        )
    }
    return trace.some(
      ({ checkpoint, value }) =>
        checkpoint === `reach` && value === requiredAction,
    )
      ? pass
      : violation(
          `replay announcement`,
          `The selected loading callback was not reached.`,
          replayAnnouncementReachLaw,
        )
  },
  calibrations: replayAnnouncementConstructions.map(({ name }) => ({
    name: `${name}: rejects missing replay callback`,
    law: replayAnnouncementReachLaw,
    history: { constructed: name },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/**
 * Retiring ownership inside a replay loader does not erase the physical
 * acquisition that returns from that callback. A released or unsubscribed
 * demand owes one unload for that returned acquisition. Whole-source cleanup
 * instead retires the adapter and must not send its old lease to another run.
 * The retained control keeps its lease after settlement. This ledger observes
 * exact adapter option identities before framework capture, plus the replay
 * completion. A retained demand reacquires after cleanup; an obsolete loader's
 * outcome cannot settle that new work. A successor truncate from the old
 * lease's unload must not start the superseded attempt. A reload from that
 * unload instead replaces two through four demands: cleanup owns the old
 * run's remaining leases, and each retained demand acquires in the new run.
 * A successor truncate from the first replay loader of two through four
 * demands supersedes that attempt at once: truncate wins, so the superseded
 * attempt releases only the acquisition its loader returns and hands off no
 * further lease. The newest replay performs every remaining handoff, so each
 * released lease is followed by its own demand's next acquisition. A
 * superseded setup that kept releasing leaves a released demand waiting while
 * another demand acquires first. Cleanup from that first loader retires the
 * attempt too, and cleanup then owns every remaining lease. A reload cannot
 * start inside a loader: it rejects as reentrant sync entry.
 * These next actions distinguish ownership that the cleanup-only terminal cut
 * cannot observe.
 * The ledger makes no post-unsubscribe status or row-publication claim.
 */
const replayLeaseActions = [
  `retain`,
  `unsubscribe`,
  `release`,
  `cleanup`,
  `restart after cleanup`,
  `truncate from unload`,
  `truncate from loader`,
  `cleanup from loader`,
  `reload from unload`,
] as const
type ReplayLeaseHistory = {
  action: (typeof replayLeaseActions)[number]
  id: number
}
const replayLeaseLaw = `A returning replay acquisition loses no release obligation when its callback retires the demand or subscription; whole-source cleanup owns retired adapter resources, retained demand reacquires in a new run, and a superseded attempt neither acquires nor hands off another lease, so each lease the newest replay releases is next reacquired for its own demand.`
const replayLeaseReachLaw = `Each replay-lease construction enters its selected callback during reacquisition.`
const requiredReplayLease = new WeakMap<
  ReplayLeaseHistory,
  ReplayLeaseHistory[`action`]
>()
const replayLeaseConstructions = replayLeaseActions.flatMap((action) =>
  Array.from({ length: 5 }, (_, index) => ({
    name: index === 0 ? action : `${action}/${index}`,
    enters: [action],
    build(sample: ReplayLeaseHistory) {
      const history = { ...sample, action }
      requiredReplayLease.set(history, action)
      return history
    },
  })),
)
oracleProperty({
  id: `subscription-reentrancy.replay-lease`,
  law: {
    statement: replayLeaseLaw,
    authority: `The glossary's acquisition lease, acquisition release, and tentative-acquisition cleanup rules; the shared lifecycle grammar's ownership law; ARCHITECTURE.md, Cleanup, restart, and detached waiters; ARCHITECTURE.md sequential lease replacement, with the maintainer decision of 2026-12-09 that a newer truncate stops a superseded replay at once.`,
    limits: `One retained filtered demand on a ready on-demand source, or two through four demands when an unload reloads the source or the first replay loader truncates or cleans it up. Reentry retains ownership, unsubscribes, releases demand, or cleans up inside its second loader call; cleanup may be followed by a fresh run with a separately held transport. A successor truncate or reload otherwise enters from the old acquisition's unload callback. Exact unload identities, acquisition count, replay completion and restarted subscription readiness are observed, not rows or arbitrary provider behavior. For the loader truncate, the order of handoffs across demands is free: unloads are compared as a set, and only each release's next acquisition is ordered.`,
  },
  owns: [
    `src/collection/subscription.ts#CollectionSubscription.startTruncateReplayDemand`,
    `src/collection/subscription.ts#CollectionSubscription.startTruncateReplayAttempt`,
  ],
  histories: {
    arbitrary: fc.record({
      action: fc.constantFrom(...replayLeaseActions),
      id: fc.integer({ min: -10, max: 10 }),
    }),
    runs: 12,
    fixedSeeds: [20261201],
    states: replayLeaseActions,
    constructed: replayLeaseConstructions,
  },
  resolve: (history) => ({
    ...history,
    requiredAction: requiredReplayLease.get(history) ?? history.action,
  }),
  model({ action, id }) {
    if (action === `reload from unload`) {
      // Cleanup owns the retired run's remaining leases. Every retained
      // logical demand acquires once in the new run, whose leases stay live.
      const snapshot = {
        callbacks: 1,
        loads: 2 * (2 + (Math.abs(id) % 3)),
        unloads: [0],
        adapterCleanups: 1,
        replay: `AbortError`,
      }
      return { held: snapshot, settled: snapshot }
    }
    if (action === `cleanup from loader`) {
      // Whole-source cleanup inside the first replay loader retires the
      // attempt and owns every remaining lease: only the lease handed off
      // before that loader is released.
      const snapshot = {
        callbacks: 1,
        loads: 3 + (Math.abs(id) % 3),
        unloads: [0],
        adapterCleanups: 1,
        replay: `AbortError`,
      }
      return { held: snapshot, settled: snapshot }
    }
    if (action === `truncate from loader`) {
      // Each original lease is released once and the superseded loader's
      // returned acquisition once. Every demand then acquires once for the
      // newest replay, right after its own lease is released, and the
      // newest replay's completion waits for those acquisitions and only
      // those: it stays pending until the last one settles, and it does not
      // wait for the superseded loader's acquisition.
      const demands = 2 + (Math.abs(id) % 3)
      const snapshot = (replay: string) => ({
        callbacks: 1,
        loads: 2 * demands + 1,
        unloads: Array.from({ length: demands + 1 }, (_, index) => index),
        adapterCleanups: 0,
        replay,
        interruptedHandoffs: [],
      })
      return {
        held: snapshot(`pending`),
        currentPartlySettled: snapshot(`pending`),
        currentSettled: snapshot(`fulfilled`),
        settled: snapshot(`fulfilled`),
      }
    }
    const retained = action === `retain` || action === `truncate from unload`
    const restarts = action === `restart after cleanup`
    const common = {
      callbacks: 1,
      loads: 2,
      unloads: action === `unsubscribe` || action === `release` ? [0, 1] : [0],
      adapterCleanups: action === `cleanup` || restarts ? 1 : 0,
    }
    const retired = action === `release` ? `fulfilled` : `AbortError`
    const held = { ...common, replay: retained ? `pending` : retired }
    if (restarts) {
      const restarted = {
        ...common,
        loads: 3,
        replay: retired,
        currentPending: true,
        subscriptionStatus: `loadingSubset`,
      }
      return {
        held,
        restarted,
        obsoleteSettled: restarted,
        settled: {
          ...restarted,
          currentPending: false,
          subscriptionStatus: `ready`,
        },
      }
    }
    return {
      held,
      settled: { ...common, replay: retained ? `fulfilled` : retired },
    }
  },
  async driver({ action, id }, observe) {
    const fromLoader = action === `truncate from loader`
    const cleanupFromLoader = action === `cleanup from loader`
    const demandCount =
      action === `reload from unload` || fromLoader || cleanupFromLoader
        ? 2 + (Math.abs(id) % 3)
        : 1
    const heldLoads = fromLoader
      ? 2 * demandCount + 1
      : cleanupFromLoader
        ? demandCount + 1
        : 2 * demandCount
    const transport = createDeferred<void>()
    const successorTransport = createDeferred<void>()
    // The loader truncate settles each replay acquisition on its own; index 0
    // is the superseded loader's acquisition, the rest belong to the newest
    // replay.
    const replayTransports: Array<ReturnType<typeof createDeferred<void>>> = []
    const loads: Array<LoadSubsetOptions> = []
    const unloads: Array<LoadSubsetOptions> = []
    // Adapter calls in order, so a release can be paired with the next
    // acquisition that follows it.
    const adapterCalls: Array<{
      kind: `load` | `unload`
      options: LoadSubsetOptions
    }> = []
    let callbacks = 0
    let adapterCleanups = 0
    let replay = `absent`
    let cleanup: Promise<void> | undefined
    let truncate!: () => true | Promise<void>
    const source = createCollection<{ id: number }>({
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      gcTime: Infinity,
      sync: {
        sync({ begin, commit, markReady, truncate: clear }) {
          markReady()
          truncate = () => {
            begin()
            clear()
            return commit()
          }
          return {
            loadSubset(options) {
              loads.push(options)
              adapterCalls.push({ kind: `load`, options })
              if (loads.length <= demandCount) return true
              const own = fromLoader ? createDeferred<void>() : undefined
              if (own) replayTransports.push(own)
              if (
                callbacks === 0 &&
                action !== `truncate from unload` &&
                action !== `reload from unload`
              ) {
                callbacks++
                if (action === `unsubscribe`) subscription.unsubscribe()
                else if (action === `release`)
                  subscription.releaseSnapshot(requestedWhere)
                else if (
                  action === `cleanup` ||
                  action === `restart after cleanup` ||
                  cleanupFromLoader
                )
                  cleanup = source.cleanup()
                else if (fromLoader) void truncate()
              }
              if (own) return own.promise
              return action === `restart after cleanup` && loads.length > 2
                ? successorTransport.promise
                : transport.promise
            },
            unloadSubset: (options) => {
              unloads.push(options)
              adapterCalls.push({ kind: `unload`, options })
              if (action === `truncate from unload` && callbacks === 0) {
                callbacks++
                void truncate()
              } else if (action === `reload from unload` && callbacks === 0) {
                callbacks++
                void source.reload()
              }
            },
            cleanup: () => {
              adapterCleanups++
            },
          }
        },
      },
    })
    const subscription = source.subscribeChanges(() => {}, {
      includeInitialState: false,
    })
    const requestedWhere = new Func(`eq`, [new PropRef([`id`]), new Value(id)])
    subscription.requestSnapshot({ where: requestedWhere })
    for (let peer = 1; peer < demandCount; peer++) {
      subscription.requestSnapshot({
        where: new Func(`eq`, [new PropRef([`id`]), new Value(id + peer)]),
      })
    }
    // A demand is named by its first acquisition's predicate.
    const demandOf = (options: LoadSubsetOptions) =>
      loads
        .slice(0, demandCount)
        .findIndex(
          (initial) =>
            JSON.stringify(initial.where) === JSON.stringify(options.where),
        )
    // A release whose next acquisition is not its own demand's, or that no
    // acquisition follows, leaves its handoff interrupted.
    const interruptedHandoffs = () =>
      adapterCalls.flatMap(({ kind, options }, position) => {
        if (kind !== `unload`) return []
        const next = adapterCalls
          .slice(position + 1)
          .find((call) => call.kind === `load`)
        const released = demandOf(options)
        const acquired = next ? demandOf(next.options) : `none`
        return acquired === released ? [] : [`${released}->${acquired}`]
      })
    const snapshot = () => {
      const unloadIndexes = unloads.map((options) => loads.indexOf(options))
      return {
        callbacks,
        loads: loads.length,
        unloads: fromLoader
          ? unloadIndexes.sort((left, right) => left - right)
          : unloadIndexes,
        adapterCleanups,
        replay,
        ...(fromLoader ? { interruptedHandoffs: interruptedHandoffs() } : {}),
      }
    }
    try {
      const receipt = truncate()
      const completion = subscription.pendingTruncateReplacement
      if (completion) {
        replay = `pending`
        void completion.then(
          () => {
            replay = `fulfilled`
          },
          (error: unknown) => {
            replay = error instanceof Error ? error.name : `other rejection`
          },
        )
      }
      await receipt
      await flush()
      if (
        callbacks === 1 &&
        loads.length === heldLoads &&
        transport.isPending()
      )
        observe(`reach`, action)
      observe(`held`, snapshot())
      if (action === `restart after cleanup`) {
        await cleanup
        source.startSyncImmediate()
        await flush()
        const restarted = () => ({
          ...snapshot(),
          currentPending: subscription.pendingTruncateReplacement !== undefined,
          subscriptionStatus: subscription.status,
        })
        observe(`restarted`, restarted())
        transport.resolve()
        await flush()
        observe(`obsoleteSettled`, restarted())
        successorTransport.resolve()
        await flush()
        observe(`settled`, restarted())
        return
      }
      if (fromLoader) {
        const [obsolete, ...current] = replayTransports
        for (const acquisition of current.slice(0, -1)) acquisition.resolve()
        await flush()
        observe(`currentPartlySettled`, snapshot())
        current.at(-1)?.resolve()
        await flush()
        observe(`currentSettled`, snapshot())
        obsolete?.resolve()
      }
      transport.resolve()
      await flush()
      observe(`settled`, snapshot())
    } finally {
      subscription.unsubscribe()
      transport.resolve()
      successorTransport.resolve()
      for (const acquisition of replayTransports) acquisition.resolve()
      await cleanup
      await source.cleanup()
    }
  },
  check({ requiredAction }, trace, expected) {
    for (const [checkpoint, prediction] of Object.entries(expected)) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(prediction))
        return violation(
          checkpoint,
          `The returning acquisition lost or duplicated its lease release.`,
          replayLeaseLaw,
          { expected: prediction, actual },
        )
    }
    return trace.some(
      ({ checkpoint, value }) =>
        checkpoint === `reach` && value === requiredAction,
    )
      ? pass
      : violation(
          `replay acquisition`,
          `The selected adapter callback was not reached.`,
          replayLeaseReachLaw,
        )
  },
  calibrations: replayLeaseConstructions.map(({ name }) => ({
    name: `${name}: rejects missing replay-lease callback`,
    law: replayLeaseReachLaw,
    history: { constructed: name },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/**
 * Replay notification precedes queued reacquisition. Its consumer can clean up
 * and restart from the terminal status event before the old setup is queued.
 * The new run's setup can therefore execute first. Old queued work must not
 * release that new acquisition. This resource ledger compares both runs and
 * both completion identities; an empty source keeps row settlement separate.
 */
const queuedReplayStates = [
  `retain current run`,
  `restart during notification`,
] as const
type QueuedReplayHistory = {
  state: (typeof queuedReplayStates)[number]
  id: number
}
const queuedReplayLaw = `Queued replay setup from a retired run neither acquires nor releases the current run's work, and the current replay waits for its own acquisition.`
const queuedReplayReachLaw = `Each construction reaches current held acquisition after its selected replay notification.`
const requiredQueuedReplay = new WeakMap<
  QueuedReplayHistory,
  QueuedReplayHistory[`state`]
>()
const queuedReplayConstructions = queuedReplayStates.map((state) => ({
  name: state,
  enters: [state],
  build(sample: QueuedReplayHistory) {
    const history = { ...sample, state }
    requiredQueuedReplay.set(history, state)
    return history
  },
}))
oracleProperty({
  id: `subscription-reentrancy.queued-replay`,
  law: {
    statement: queuedReplayLaw,
    authority: `ARCHITECTURE.md, Cleanup, restart, and detached waiters; the glossary's sync run, acquisition lease and acquisition release rules. SyncAppliedReceipt permits cleanup abandonment of the old transaction.`,
    limits: `One direct retained demand on an empty on-demand source, a replay-start notification, synchronous adapter cleanup, and optional restart from the public cleaned-up event. One new held acquisition is observed before and after transport settlement. No provider or dependent query is modeled.`,
  },
  owns: [
    `src/collection/subscription.ts#CollectionSubscription.handleTruncate`,
    `src/collection/subscription.ts#CollectionSubscription.startTruncateReplayAttempt`,
  ],
  histories: {
    arbitrary: fc.record({
      state: fc.constantFrom(...queuedReplayStates),
      id: fc.integer({ min: -10, max: 10 }),
    }),
    runs: 12,
    fixedSeeds: [20261201],
    states: queuedReplayStates,
    constructed: queuedReplayConstructions,
  },
  resolve: (history) => ({
    ...history,
    requiredState: requiredQueuedReplay.get(history) ?? history.state,
  }),
  model({ state }) {
    const restarts = state === `restart during notification`
    const common = {
      runs: restarts ? 2 : 1,
      loads: 2,
      releases: restarts ? [] : [0],
      adapterCleanups: restarts ? [1] : [],
      currentSignalAborted: false,
    }
    return {
      commit: restarts ? [`applied`, `AbortError`] : [`applied`],
      checkpoints: {
        held: {
          ...common,
          original: restarts ? `AbortError` : `pending`,
          current: `pending`,
        },
        settled: {
          ...common,
          original: restarts ? `AbortError` : `fulfilled`,
          current: `fulfilled`,
        },
      },
    }
  },
  async driver({ state, id }, observe) {
    const restarts = state === `restart during notification`
    const gate = createDeferred<void>()
    const loads: Array<{ run: number; options: LoadSubsetOptions }> = []
    const released: Array<LoadSubsetOptions> = []
    const adapterCleanups: Array<number> = []
    let runs = 0
    let original = `absent`
    let current = `absent`
    let commitResult = `not returned`
    let cleanup: Promise<void> | undefined
    let truncate!: () => true | Promise<void>
    const source = createCollection<{ id: number }>({
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      gcTime: Infinity,
      sync: {
        sync({ begin, commit, markReady, truncate: clear }) {
          const run = ++runs
          markReady()
          truncate = () => {
            begin()
            clear()
            return commit()
          }
          return {
            loadSubset(options) {
              loads.push({ run, options })
              return loads.length === 1 ? true : gate.promise
            },
            unloadSubset: (options) => {
              released.push(options)
            },
            cleanup: () => {
              adapterCleanups.push(run)
            },
          }
        },
      },
    })
    const subscription = source.subscribeChanges(() => {}, {
      includeInitialState: false,
      onTruncateReplayStart(completion) {
        original = `pending`
        void completion.then(
          () => {
            original = `fulfilled`
          },
          (error: unknown) => {
            original = error instanceof Error ? error.name : `other rejection`
          },
        )
        if (restarts && runs === 1) cleanup = source.cleanup()
      },
    })
    subscription.requestSnapshot({
      where: new Func(`eq`, [new PropRef([`id`]), new Value(id)]),
    })
    const stop = source.on(`status:change`, ({ status }) => {
      if (restarts && status === `cleaned-up` && runs === 1)
        source.startSyncImmediate()
    })
    const snapshot = () => ({
      commit: commitResult,
      runs,
      loads: loads.length,
      releases: released.map((options) =>
        loads.findIndex((load) => load.options === options),
      ),
      adapterCleanups: [...adapterCleanups],
      currentSignalAborted: loads.at(-1)?.options.signal?.aborted,
      original,
      current,
    })
    try {
      try {
        await truncate()
        commitResult = `applied`
      } catch (error) {
        commitResult = error instanceof Error ? error.name : `other rejection`
      }
      await flush()
      const completion = subscription.pendingTruncateReplacement
      if (completion) {
        current = `pending`
        void completion.then(
          () => {
            current = `fulfilled`
          },
          (error: unknown) => {
            current = error instanceof Error ? error.name : `other rejection`
          },
        )
      }
      if (loads.length === 2 && runs === (restarts ? 2 : 1) && gate.isPending())
        observe(`reach`, state)
      observe(`held`, snapshot())
      gate.resolve()
      await flush()
      observe(`settled`, snapshot())
    } finally {
      stop()
      subscription.unsubscribe()
      gate.resolve()
      await cleanup
      await source.cleanup()
    }
  },
  check({ requiredState }, trace, expected) {
    for (const [checkpoint, prediction] of Object.entries(
      expected.checkpoints,
    )) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      const { commit, ...observation } = (actual ?? {}) as Record<
        string,
        unknown
      >
      if (
        !expected.commit.some((permitted) => permitted === commit) ||
        JSON.stringify(observation) !== JSON.stringify(prediction)
      )
        return violation(
          checkpoint,
          `Obsolete queued setup disturbed the current acquisition or completion.`,
          queuedReplayLaw,
          { expected: prediction, actual },
        )
    }
    return trace.some(
      ({ checkpoint, value }) =>
        checkpoint === `reach` && value === requiredState,
    )
      ? pass
      : violation(
          `queued replay`,
          `The selected current acquisition was not reached.`,
          queuedReplayReachLaw,
        )
  },
  calibrations: queuedReplayConstructions.map(({ name }) => ({
    name: `${name}: rejects missing queued-replay reach`,
    law: queuedReplayReachLaw,
    history: { constructed: name },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/**
 * A parked caller has a cancellation listener but no physical acquisition.
 * Its settlement ends that listener's lifetime. A later acquisition retains
 * its separate caller-signal listener only until its lease is released.
 * Reusing one non-aborted signal across requests distinguishes bounded active
 * ownership from listeners retained by historical waits (ARCHITECTURE law 13).
 * The driver observes real AbortSignal registrations, honoring native `once`
 * removal; the model counts only live waits and acquisition leases.
 */
const parkedAdmissionActions = [
  `fulfill`,
  `reject`,
  `release parked`,
  `abort parked`,
] as const
type ParkedAdmissionHistory = {
  action: (typeof parkedAdmissionActions)[number]
  cycles: number
  id: number
}
const parkedAdmissionLaw = `A parked caller settles with its current work or retirement, starts no obsolete acquisition, and retains no cancellation listener after that wait and its acquisition lease end.`
const parkedAdmissionReachLaw = `Every parked-admission construction enters its selected outcome with no historical listener retained.`
const requiredParkedAdmission = new WeakMap<ParkedAdmissionHistory, string>()
const parkedAdmissionConstructions = parkedAdmissionActions.flatMap((action) =>
  Array.from({ length: 5 }, (_, index) => ({
    name: `${action}/${index}`,
    enters: [action],
    build(sample: ParkedAdmissionHistory) {
      const history = {
        ...sample,
        action,
        cycles: action === `abort parked` ? 1 : sample.cycles,
      }
      requiredParkedAdmission.set(history, action)
      return history
    },
  })),
)

oracleProperty({
  id: `subscription-reentrancy.parked-admission`,
  law: {
    statement: parkedAdmissionLaw,
    authority: `The shared lifecycle grammar's caller-outcome and abort laws, the glossary's acquisition lease lifetime, and ARCHITECTURE law 13's bound on historical attempts; the lifecycle-history owner's abort-listener space observation.`,
    limits: `A direct on-demand subscription requests while its source is cleaned up. One to three waits reuse one caller signal; abort is a single wait because an aborted signal cannot admit another. The new run's load fulfills or rejects, or the wait retires before restart. Only caller settlement, adapter entries and caller-signal listeners are modeled.`,
  },
  owns: [
    `src/collection/subscription.ts#CollectionSubscription.startSubsetDemand`,
    `src/collection/subscription.ts#CollectionSubscription.startTruncateReplayDemand`,
  ],
  histories: {
    arbitrary: fc.oneof(
      fc.record({
        action: fc.constant(`abort parked` as const),
        cycles: fc.constant(1),
        id: fc.integer({ min: -10, max: 10 }),
      }),
      fc.record({
        action: fc.constantFrom(
          `fulfill` as const,
          `reject` as const,
          `release parked` as const,
        ),
        cycles: fc.integer({ min: 1, max: 3 }),
        id: fc.integer({ min: -10, max: 10 }),
      }),
    ),
    runs: 12,
    fixedSeeds: [20261201],
    states: parkedAdmissionActions,
    constructed: parkedAdmissionConstructions,
  },
  resolve: (history) => ({
    ...history,
    requiredAction: requiredParkedAdmission.get(history) ?? history.action,
  }),
  model({ action, cycles }) {
    const acquired = action === `fulfill` || action === `reject`
    const outcome =
      action === `fulfill`
        ? `fulfilled`
        : action === `reject`
          ? `failed`
          : `AbortError`
    return Array.from({ length: cycles }, (_, index) => {
      const previousLoads = acquired ? index : 0
      return {
        parked: {
          accepted: true,
          outcome: `pending`,
          listeners: 1,
          loads: previousLoads,
          status: `ready`,
        },
        // A retired wait settles at its retirement, before any restart: it
        // rejects, keeps no caller-signal listener, and starts no load.
        ...(acquired
          ? {}
          : { retired: { outcome, listeners: 0, loads: previousLoads } }),
        resumed: {
          outcome: acquired ? `pending` : outcome,
          listeners: acquired ? 2 : 0,
          loads: previousLoads + Number(acquired),
          status: acquired ? `loadingSubset` : `ready`,
        },
        settled: {
          outcome,
          listeners: Number(acquired),
          loads: previousLoads + Number(acquired),
          status: `ready`,
        },
        released: {
          outcome,
          listeners: 0,
          loads: previousLoads + Number(acquired),
          status: `ready`,
        },
      }
    })
  },
  async driver({ action, cycles, id }, observe) {
    const controller = new AbortController()
    const signal = controller.signal
    const listeners = new Map<unknown, boolean>()
    const add = signal.addEventListener.bind(signal)
    const remove = signal.removeEventListener.bind(signal)
    // A native once-listener removes itself during abort dispatch. Observe
    // that automatic release as well as explicit removeEventListener calls.
    add(
      `abort`,
      () => {
        for (const [listener, once] of listeners)
          if (once) listeners.delete(listener)
      },
      { once: true },
    )
    signal.addEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: AddEventListenerOptions | boolean,
    ) => {
      if (type === `abort`)
        listeners.set(listener, typeof options === `object` && !!options.once)
      add(type, listener, options)
    }) as AbortSignal[`addEventListener`]
    signal.removeEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: EventListenerOptions | boolean,
    ) => {
      listeners.delete(listener)
      remove(type, listener, options)
    }) as AbortSignal[`removeEventListener`]
    let transport = createDeferred<void>()
    let loads = 0
    const failure = new Error(`Parked acquisition failed`)
    const source = createCollection<{ id: number }>({
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      startSync: true,
      gcTime: Infinity,
      sync: {
        sync({ markReady }) {
          markReady()
          return {
            loadSubset() {
              loads++
              return transport.promise
            },
          }
        },
      },
    })
    const subscription = source.subscribeChanges(() => {}, {
      includeInitialState: false,
    })
    try {
      for (let cycle = 0; cycle < cycles; cycle++) {
        await source.cleanup()
        transport = createDeferred<void>()
        let outcome = `pending`
        const requestedWhere = new Func(`eq`, [
          new PropRef([`id`]),
          new Value(id + cycle),
        ])
        const accepted = subscription.requestSnapshot({
          where: requestedWhere,
          signal,
          onLoadSubsetResult(result) {
            if (result === true) outcome = `literal true`
            else
              void result.then(
                () => {
                  outcome = `fulfilled`
                },
                (error: unknown) => {
                  outcome =
                    error === failure
                      ? `failed`
                      : error instanceof Error
                        ? error.name
                        : `unexpected rejection`
                },
              )
          },
        })
        const snapshot = () => ({
          outcome,
          listeners: listeners.size,
          loads,
          status: subscription.status,
        })
        observe(`parked/${cycle}`, { accepted, ...snapshot() })
        if (action === `release parked`)
          subscription.releaseSnapshot(requestedWhere)
        else if (action === `abort parked`) controller.abort()
        await flush()
        if (action === `release parked` || action === `abort parked`)
          observe(`retired/${cycle}`, {
            outcome,
            listeners: listeners.size,
            loads,
          })
        source.startSyncImmediate()
        await flush()
        observe(`resumed/${cycle}`, snapshot())
        if (action === `reject`) transport.reject(failure)
        else transport.resolve()
        await flush()
        observe(`settled/${cycle}`, snapshot())
        subscription.releaseSnapshot(requestedWhere)
        await flush()
        observe(`released/${cycle}`, snapshot())
      }
      observe(`reach`, action)
    } finally {
      transport.resolve()
      subscription.unsubscribe()
      await source.cleanup()
    }
  },
  check({ requiredAction }, trace, expected) {
    for (const [cycle, checkpoints] of expected.entries())
      for (const [phase, wanted] of Object.entries(checkpoints)) {
        const checkpoint = `${phase}/${cycle}`
        const actual = trace.find(
          (entry) => entry.checkpoint === checkpoint,
        )?.value
        if (JSON.stringify(actual) !== JSON.stringify(wanted))
          return violation(
            checkpoint,
            `A parked wait retained historical cancellation work or settled with obsolete work.`,
            parkedAdmissionLaw,
            { expected: wanted, actual },
          )
      }
    return trace.some(
      ({ checkpoint, value }) =>
        checkpoint === `reach` && value === requiredAction,
    )
      ? pass
      : violation(
          `parked admission`,
          `The required parked outcome was not reached.`,
          parkedAdmissionReachLaw,
        )
  },
  calibrations: parkedAdmissionConstructions.map(({ name }) => ({
    name: `${name}: rejects missing parked outcome`,
    law: parkedAdmissionReachLaw,
    history: { constructed: name },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/**
 * A held peer can keep one replay alive across many failed demands. Retiring
 * each failed demand must release its failure entry, rather than accumulating
 * historical owners in the current replay (ARCHITECTURE law 13).
 * The expected count comes from active failed owners. A test-only diagnostic
 * reads the current failure-map size; it is not a heap measure or runtime API.
 * Rows and failure retention after the entire replay is discarded are outside
 * this projection. The held peer proves that whole-replay disposal cannot hide
 * a missing per-demand release.
 *
 * Two grammar dimensions vary how the failure arrives. The adapter rejects
 * the failed load or throws synchronously, which core treats as a rejection
 * (LoadSubsetFn contract). The first failed demand is admitted while the
 * replay is held, or it already existed and the replay's own reacquisition
 * of it fails. Later cycles always admit a new demand.
 */
const retiredFailureState = `retired failed demand while peer held`
const failureOrigins = [`admitted`, `reacquired`] as const
const failureModes = [`reject`, `throw`] as const
type FailureOrigin = (typeof failureOrigins)[number]
type FailureMode = (typeof failureModes)[number]
const retiredFailureCell = (origin: FailureOrigin, mode: FailureMode) =>
  `retired ${origin} demand after ${mode === `throw` ? `a synchronous throw` : `a rejection`} while peer held`
const retiredFailureCells = failureOrigins.flatMap((origin) =>
  failureModes.map((mode) => ({ origin, mode })),
)
const retiredFailureLaw = `An open replay retains failure entries only for its active failed demands; retiring historical failed demands does not grow replay state while a peer remains held.`
const retiredFailureReachLaw = `Constructed failure-retirement histories release a failed demand while the peer's acquisition and replay remain pending.`
type RetiredFailureHistory = {
  id: number
  cycles: number
  origin: FailureOrigin
  mode: FailureMode
}
const requiredRetiredFailure = new WeakMap<RetiredFailureHistory, string>()
const retiredFailureConstructions = [
  ...Array.from({ length: 5 }, (_, index) => ({
    name: `${retiredFailureState}/${index}`,
    enters: [retiredFailureState],
    build(sample: RetiredFailureHistory) {
      const history = { ...sample, cycles: Math.max(sample.cycles, 2) }
      requiredRetiredFailure.set(history, retiredFailureState)
      return history
    },
  })),
  ...retiredFailureCells.flatMap(({ origin, mode }) =>
    Array.from({ length: 3 }, (_, index) => ({
      name: `${retiredFailureCell(origin, mode)}/${index}`,
      enters: [retiredFailureCell(origin, mode)],
      build(sample: RetiredFailureHistory) {
        const history = { ...sample, origin, mode }
        requiredRetiredFailure.set(history, retiredFailureCell(origin, mode))
        return history
      },
    })),
  ),
]

oracleProperty({
  id: `subscription-reentrancy.retired-failure-space`,
  law: {
    statement: retiredFailureLaw,
    authority: `ARCHITECTURE.md normative law 13 (state scales with active demands and current private replay state, not settled historical attempts), composed with the shared lifecycle grammar's demand retirement law.`,
    limits: `One held direct-subscription replay peer and one to four sequentially failed and retired demands, with no source rows. Each failure is a rejection or a synchronous throw; the first failed demand is admitted during the held replay or reacquired by it. A representation-specific test diagnostic counts the current failure Map while the replay is held. No superseding truncate between failure and retirement, and no general heap, provider, query graph, or post-disposal object-retention claim.`,
  },
  owns: [
    `src/collection/subscription.ts#CollectionSubscription.removeTruncateReplayParticipant`,
    `src/collection/subscription.ts#CollectionSubscription.checkTruncateReplayComplete`,
  ],
  histories: {
    arbitrary: fc.record({
      id: fc.integer({ min: -10, max: 10 }),
      cycles: fc.integer({ min: 1, max: 4 }),
      origin: fc.constantFrom(...failureOrigins),
      mode: fc.constantFrom(...failureModes),
    }),
    runs: 12,
    fixedSeeds: [20261201],
    states: [
      retiredFailureState,
      ...retiredFailureCells.map(({ origin, mode }) =>
        retiredFailureCell(origin, mode),
      ),
    ],
    constructed: retiredFailureConstructions,
  },
  resolve: (history) => ({
    ...history,
    requiredState: requiredRetiredFailure.get(history),
  }),
  model({ cycles }) {
    return {
      cycles: Array.from({ length: cycles }, () => ({
        failed: { entries: 1, replayPending: true },
        retired: { entries: 0, replayPending: true },
      })),
      finished: { replay: `fulfilled`, status: `ready` },
    }
  },
  async driver({ cycles, id, origin, mode }, observe) {
    const peer = createDeferred<void>()
    let transient = createDeferred<void>()
    let failing: Func | undefined
    let replaying = false
    let loads = 0
    let truncate!: () => true | Promise<void>
    const retainedWhere = new Func(`eq`, [new PropRef([`id`]), new Value(id)])
    const source = createCollection<{ id: number }>({
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      gcTime: Infinity,
      sync: {
        sync({ begin, commit, markReady, truncate: clear }) {
          markReady()
          truncate = () => {
            replaying = true
            begin()
            clear()
            return commit()
          }
          return {
            loadSubset(options) {
              loads++
              if (!replaying) return true
              if (options.where === retainedWhere) return peer.promise
              if (mode === `throw` && options.where === failing)
                throw new Error(`Failed transient load`)
              return transient.promise
            },
          }
        },
      },
    })
    const subscription = source.subscribeChanges(() => {}, {
      includeInitialState: false,
    })
    const diagnostic = () => {
      const state: unknown = Reflect.get(subscription, `truncateReplayState`)
      const failures: unknown =
        state !== null && typeof state === `object`
          ? Reflect.get(state, `failures`)
          : undefined
      return {
        entries: failures instanceof Map ? failures.size : null,
        replayPending: subscription.pendingTruncateReplacement !== undefined,
      }
    }
    const whereFor = (cycle: number) =>
      new Func(`eq`, [new PropRef([`id`]), new Value(id + cycle + 1)])
    // A reacquired failure belongs to a demand that existed before the
    // truncate, so the replay's own acquisition of it fails.
    const reacquired = origin === `reacquired` ? whereFor(0) : undefined
    try {
      subscription.requestSnapshot({ where: retainedWhere })
      if (reacquired) {
        failing = reacquired
        subscription.requestSnapshot({ where: reacquired })
      }
      await truncate()
      await flush()
      const completion = subscription.pendingTruncateReplacement
      let replay = completion ? `pending` : `absent`
      void completion?.then(
        () => {
          replay = `fulfilled`
        },
        () => {
          replay = `rejected`
        },
      )
      for (let cycle = 0; cycle < cycles; cycle++) {
        const requestedWhere =
          cycle === 0 && reacquired ? reacquired : whereFor(cycle)
        if (requestedWhere !== reacquired) {
          transient = createDeferred<void>()
          failing = requestedWhere
          subscription.requestSnapshot({ where: requestedWhere })
        }
        if (mode === `reject`)
          transient.reject(new Error(`Failed transient ${cycle}`))
        await flush()
        observe(`failed/${cycle}`, diagnostic())
        subscription.releaseSnapshot(requestedWhere)
        await flush()
        observe(`retired/${cycle}`, diagnostic())
      }
      if (
        peer.isPending() &&
        replay === `pending` &&
        loads === cycles + (reacquired ? 3 : 2)
      ) {
        observe(`reach`, retiredFailureState)
        observe(`reach`, retiredFailureCell(origin, mode))
      }
      peer.resolve()
      await flush()
      observe(`finished`, { replay, status: subscription.status })
    } finally {
      peer.resolve()
      transient.resolve()
      subscription.unsubscribe()
      await source.cleanup()
    }
  },
  check({ requiredState }, trace, expected) {
    for (const [cycle, checkpoints] of expected.cycles.entries())
      for (const [phase, wanted] of Object.entries(checkpoints)) {
        const checkpoint = `${phase}/${cycle}`
        const actual = trace.find(
          (entry) => entry.checkpoint === checkpoint,
        )?.value
        if (JSON.stringify(actual) !== JSON.stringify(wanted))
          return violation(
            checkpoint,
            `The held replay retained a retired demand's failure.`,
            retiredFailureLaw,
            { expected: wanted, actual },
          )
      }
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `finished`,
    )?.value
    if (JSON.stringify(actual) !== JSON.stringify(expected.finished))
      return violation(
        `finished`,
        `The surviving peer did not complete after every failed demand retired.`,
        retiredFailureLaw,
        { expected: expected.finished, actual },
      )
    return !requiredState ||
      trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `reach` && value === requiredState,
      )
      ? pass
      : violation(
          `retired failure reach`,
          `The history did not retire demand while its peer remained held.`,
          retiredFailureReachLaw,
        )
  },
  calibrations: retiredFailureConstructions.map(({ name }) => ({
    name: `${name}: rejects missing held-peer retirement`,
    law: retiredFailureReachLaw,
    history: { constructed: name },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/**
 * An ordinary acquisition's settlement ends subscription loading whether or
 * not its caller supplied an error callback. A synchronous adapter throw is a
 * rejected acquisition, not a second admission path. The caller and lastError
 * retain the original Error; a supplied scoped callback receives that same
 * error for this subscription. Omitting the optional callback creates no
 * uncaught callback error. No callback multiplicity is prescribed here.
 *
 * The reference depends only on the authored transport outcome and whether
 * the callback exists. The driver performs one real explicit snapshot with
 * no source rows, observes the public result/error/status after settlement,
 * and records whether the supplied callback saw its matching payload. The
 * microtask recorder preserves the callback's execution turn and captures
 * uncaught callback errors as observations for the same comparison. No
 * replay, source publication, callback exception or external provider is
 * claimed. Literal true and fulfillment are controls for error-only delivery.
 */
const acquisitionCallbackOutcomes = [
  `true`,
  `fulfill`,
  `reject`,
  `throw`,
] as const
type AcquisitionCallbackHistory = {
  provided: boolean
  outcome: (typeof acquisitionCallbackOutcomes)[number]
  id: number
}
const acquisitionCallbackState = ({
  provided,
  outcome,
}: AcquisitionCallbackHistory) =>
  `${provided ? `scoped handler` : `no handler`}: ${outcome}`
const acquisitionCallbackCases = [false, true].flatMap((provided) =>
  acquisitionCallbackOutcomes.map((outcome) => ({ provided, outcome })),
)
const acquisitionCallbackLaw = `Ordinary acquisition settlement restores subscription readiness and preserves its result/error independently of optional scoped error-handler registration.`
const acquisitionCallbackReachLaw = `Every constructed callback history enters exactly one ordinary physical acquisition with its selected transport outcome and handler option.`
const requiredAcquisitionCallback = new WeakMap<
  AcquisitionCallbackHistory,
  string
>()
const acquisitionCallbackConstructions = acquisitionCallbackCases.flatMap(
  (shape) =>
    Array.from({ length: 5 }, (_, index) => ({
      name: `${acquisitionCallbackState({ ...shape, id: 0 })}/${index}`,
      enters: [acquisitionCallbackState({ ...shape, id: 0 })],
      build(sample: AcquisitionCallbackHistory) {
        const history = { ...sample, ...shape }
        requiredAcquisitionCallback.set(
          history,
          acquisitionCallbackState(history),
        )
        return history
      },
    })),
)
oracleProperty({
  id: `subscription-reentrancy.acquisition-error-option`,
  law: {
    statement: acquisitionCallbackLaw,
    authority: `SubscribeChangesOptions.onLoadSubsetError and SubscriptionLoadSubsetErrorEvent; LoadSubsetFn's literal-true/Promise and throw-as-rejection contract; the shared lifecycle grammar's subscription-readiness and acquisition-settlement laws.`,
    limits: `One ordinary on-demand acquisition with a numeric predicate and no source rows. Supplied/absent callback crosses literal true, fulfillment, asynchronous rejection and synchronous throw. Callback payload identity is checked without requiring an exact notification count. No replay, callback error, publication or provider claim.`,
  },
  owns: [
    `src/collection/subscription.ts#CollectionSubscription.constructor`,
    `src/collection/subscription.ts#CollectionSubscription.observeLoadSubsetResult`,
    `src/collection/subscription.ts#CollectionSubscription.recordLoadSubsetError`,
  ],
  histories: {
    arbitrary: fc.record({
      provided: fc.boolean(),
      outcome: fc.constantFrom(...acquisitionCallbackOutcomes),
      id: fc.integer({ min: -100, max: 100 }),
    }),
    runs: 12,
    fixedSeeds: [20261201],
    states: acquisitionCallbackCases.map((shape) =>
      acquisitionCallbackState({ ...shape, id: 0 }),
    ),
    constructed: acquisitionCallbackConstructions,
  },
  resolve: (history) => ({
    ...history,
    requiredState:
      requiredAcquisitionCallback.get(history) ??
      acquisitionCallbackState(history),
  }),
  model({ provided, outcome }) {
    const fails = outcome === `reject` || outcome === `throw`
    return {
      caller: outcome === `true` ? `true` : fails ? `own Error` : `fulfilled`,
      ownError: fails,
      notified: provided && fails,
      status: `ready`,
      uncaughtErrors: 0,
    }
  },
  async driver(history, observe) {
    const transport = createDeferred<void>()
    const failure = new Error(`Acquisition failed for ${history.id}`)
    let loads = 0
    let caller = `pending`
    let notified = false
    const source = createCollection<{ id: number }>({
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      gcTime: Infinity,
      sync: {
        sync({ markReady }) {
          markReady()
          return {
            loadSubset() {
              loads++
              if (history.outcome === `true`) return true
              if (history.outcome === `throw`) throw failure
              return transport.promise
            },
          }
        },
      },
    })
    const subscription = source.subscribeChanges(() => {}, {
      includeInitialState: false,
      ...(history.provided
        ? {
            onLoadSubsetError(event: SubscriptionLoadSubsetErrorEvent) {
              notified ||=
                event.error === failure && event.subscription === subscription
            },
          }
        : {}),
    })
    const uncaught = captureMicrotaskErrors()
    try {
      subscription.requestSnapshot({
        where: new Func(`eq`, [new PropRef([`id`]), new Value(history.id)]),
        onLoadSubsetResult(result) {
          if (result === true) caller = `true`
          else
            void result.then(
              () => {
                caller = `fulfilled`
              },
              (error: unknown) => {
                caller = error === failure ? `own Error` : `other rejection`
              },
            )
        },
      })
      if (history.outcome === `reject`) transport.reject(failure)
      else transport.resolve()
      await flush()
      observe(`acquisition settled`, {
        caller,
        ownError: subscription.lastError === failure,
        notified,
        status: subscription.status,
        uncaughtErrors: uncaught.errors.length,
      })
      if (loads === 1 && caller !== `pending`)
        observe(`reach`, acquisitionCallbackState(history))
    } finally {
      transport.resolve()
      try {
        subscription.unsubscribe()
        await source.cleanup()
      } finally {
        uncaught.restore()
      }
    }
  },
  check({ requiredState }, trace, expected) {
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `acquisition settled`,
    )?.value
    if (JSON.stringify(actual) !== JSON.stringify(expected))
      return violation(
        `acquisition settled`,
        `Optional callback registration changed the caller's acquisition result, scoped error or settled readiness.`,
        acquisitionCallbackLaw,
        { expected, actual },
      )
    return trace.some(
      ({ checkpoint, value }) =>
        checkpoint === `reach` && value === requiredState,
    )
      ? pass
      : violation(
          `acquisition option reach`,
          `The ordinary acquisition did not reach its authored outcome and callback option.`,
          acquisitionCallbackReachLaw,
        )
  },
  calibrations: acquisitionCallbackConstructions.map(({ name }) => ({
    name: `${name}: rejects missing callback option reach`,
    law: acquisitionCallbackReachLaw,
    history: { constructed: name },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/**
 * emitEvents reports this invocation's synchronous delivery. It returns true
 * after invoking its callback, including an empty ready notification or a
 * callback that unsubscribes. Suppressed and privately buffered delivery return
 * false. A callback exception propagates and produces no Boolean result.
 * Authority: maintainer decision subscription-emit-result-2026-12-01, recorded
 * in the live-query replay convergence review. This law specifies no callback
 * multiplicity or additional source-publication ordering.
 *
 * The recorder gives emitEvents and both snapshot operations separate spans.
 * The callback marks only its immediate operation before authored reentry.
 * Thus a snapshot inside a predicate cannot count as the enclosing emitEvents
 * delivery. The independent relation compares each result with that causal
 * delivery; authored scenarios additionally require forwarding, suppression,
 * buffering, empty readiness, nested snapshots, retirement, and propagation.
 * Public source writes and markReady supply the receiving paths. A held real
 * subset acquisition supplies the private replacement. No provider or framework
 * scheduling claim follows from these controlled source histories.
 */
const emitResultStates = [
  `forward source rows`,
  `exclude source rows`,
  `buffer replacement rows`,
  `empty ready notification`,
  `earlier subscriber unsubscribes target`,
  `predicate unsubscribes target`,
  `predicate reads snapshot`,
  `predicate reads limited snapshot`,
  `callback unsubscribes target`,
  `callback throws`,
] as const
type EmitResultHistory = {
  state: (typeof emitResultStates)[number]
  base: number
  count: number
}
type EmitOperation = `emitEvents` | `requestSnapshot` | `requestLimitedSnapshot`
type EmitOperationSpan = {
  operation: EmitOperation
  phase: `action` | `completion`
  inputLength: number | null
  callbackSizes: Array<number>
  outcome:
    | { kind: `boolean`; value: boolean }
    | { kind: `other return`; type: string }
    | { kind: `throw`; ownError: boolean }
    | { kind: `unfinished` }
}
type EmitResultObservation = {
  spans: Array<EmitOperationSpan>
  actionError: `none` | `own Error` | `other Error`
  unattributedCallbacks: number
}
const emitResultLaw = `Each emitEvents invocation returns true exactly after its own synchronous callback delivery, returns false when suppressing or buffering delivery, and propagates a callback exception without returning a Boolean.`
const emitResultReachLaw = `Each constructed delivery history reaches its authored source-publication, snapshot, readiness, buffering or retirement cut.`
const requiredEmitResult = new WeakMap<EmitResultHistory, string>()
const emitResultConstructions = emitResultStates.flatMap((state) =>
  Array.from({ length: 5 }, (_, index) => ({
    name: `${state}/${index}`,
    enters: [state],
    build(sample: EmitResultHistory) {
      const history = { ...sample, state }
      requiredEmitResult.set(history, state)
      return history
    },
  })),
)
oracleProperty({
  id: `subscription-reentrancy.emit-result`,
  law: {
    statement: emitResultLaw,
    authority: `Maintainer decision subscription-emit-result-2026-12-01 in docs/contributing/oracle-reviews/2026-11-24-live-query-replay-convergence.md; CollectionSubscription.emitEvents's documented Boolean result.`,
    limits: `One direct on-demand subscription and one through three source rows with finite numeric payloads. Public source commits, initial empty markReady, one optional earlier subscriber, one predicate or callback reentry, and one held subset acquisition supply the receiving cuts. The only authored exception comes directly from this invocation's callback; composed nested exceptions are outside this grammar. Nested snapshot spans preserve operation causality without prescribing callback multiplicity. Completion through this method is a measured receiving premise. No external provider or framework scheduling claim.`,
  },
  owns: [`src/collection/subscription.ts#CollectionSubscription.emitEvents`],
  histories: {
    arbitrary: fc.record({
      state: fc.constantFrom(...emitResultStates),
      base: fc.integer({ min: -100, max: 100 }),
      count: fc.integer({ min: 1, max: 3 }),
    }),
    runs: 16,
    fixedSeeds: [20261201],
    states: emitResultStates,
    constructed: emitResultConstructions,
  },
  resolve: (history) => ({
    ...history,
    requiredState: requiredEmitResult.get(history) ?? history.state,
  }),
  // These predictions come from the authored operation, not the implementation's
  // filtering or buffering branches. The causal Boolean relation is shared by
  // every recorded emitEvents invocation, including completion publications.
  model({ state }) {
    return {
      forwardsDuringAction: [
        `forward source rows`,
        `empty ready notification`,
        `callback unsubscribes target`,
        `callback throws`,
      ].includes(state),
      throwOrigin: state === `callback throws` ? `direct callback` : `none`,
      forwardsOnCompletion: state === `buffer replacement rows`,
    }
  },
  async driver({ state, base, count }, observe) {
    type EmitRow = { id: string; value: number; gate: { accept: boolean } }
    const transport = createDeferred<void>()
    const failure = new Error(`Delivery callback failed for ${base}`)
    const stack: Array<EmitOperationSpan> = []
    const spans: Array<EmitOperationSpan> = []
    let phase: EmitOperationSpan[`phase`] = `action`
    let armed = false
    const receiving = {
      reentered: false,
      retired: false,
      earlierEntered: false,
      held: false,
    }
    let loads = 0
    let unattributedCallbacks = 0
    let actionError: EmitResultObservation[`actionError`] = `none`
    let operations!: {
      begin: () => void
      write: (message: { type: `insert`; value: EmitRow }) => void
      commit: () => true | Promise<void>
      truncate: () => void
      markReady: () => void
    }
    const source = createCollection<EmitRow>({
      getKey: (row) => row.id,
      autoIndex: `off`,
      syncMode: `on-demand`,
      gcTime: Infinity,
      sync: {
        sync({ begin, write, commit, truncate, markReady }) {
          operations = { begin, write, commit, truncate, markReady }
          if (state !== `empty ready notification`) markReady()
          return {
            loadSubset() {
              return ++loads === 1 ? true : transport.promise
            },
          }
        },
      },
    })
    source.startSyncImmediate()
    const earlier =
      state === `earlier subscriber unsubscribes target`
        ? source.subscribeChanges(() => {
            if (!armed) return
            receiving.earlierEntered = true
            subscription.unsubscribe()
            receiving.retired = true
          })
        : undefined
    const subscription = source.subscribeChanges(
      (changes) => {
        const current = stack.at(-1)
        if (current) current.callbackSizes.push(changes.length)
        else if (armed) unattributedCallbacks++
        if (!armed) return
        if (state === `callback unsubscribes target`) {
          subscription.unsubscribe()
          receiving.retired = true
        }
        if (state === `callback throws`) throw failure
      },
      {
        whereExpression: new Func(`eq`, [
          new PropRef([`gate`, `accept`]),
          new Value(true),
        ]),
      },
    )
    function within<T>(
      operation: EmitOperation,
      inputLength: number | null,
      run: () => T,
    ): T {
      const span: EmitOperationSpan = {
        operation,
        phase,
        inputLength,
        callbackSizes: [],
        outcome: { kind: `unfinished` },
      }
      stack.push(span)
      try {
        const returned = run()
        span.outcome =
          typeof returned === `boolean`
            ? { kind: `boolean`, value: returned }
            : { kind: `other return`, type: typeof returned }
        return returned
      } catch (error) {
        span.outcome = { kind: `throw`, ownError: error === failure }
        throw error
      } finally {
        stack.pop()
        if (armed) spans.push(span)
      }
    }
    const emit = subscription.emitEvents.bind(subscription)
    const snapshot = subscription.requestSnapshot.bind(subscription)
    const limited = subscription.requestLimitedSnapshot.bind(subscription)
    const emitSpy = vi
      .spyOn(subscription, `emitEvents`)
      .mockImplementation((changes) =>
        within(`emitEvents`, changes.length, () => emit(changes)),
      )
    const snapshotSpy = vi
      .spyOn(subscription, `requestSnapshot`)
      .mockImplementation((options) =>
        within(`requestSnapshot`, null, () => snapshot(options)),
      )
    const limitedSpy = vi
      .spyOn(subscription, `requestLimitedSnapshot`)
      .mockImplementation((options) =>
        within(`requestLimitedSnapshot`, null, () => limited(options)),
      )
    const orderBy: OrderBy = [
      {
        expression: new PropRef([`value`]),
        compareOptions: {
          direction: `asc`,
          nulls: `last`,
          stringSort: `lexical`,
        },
      },
    ]
    const reenter = () => {
      if (!armed || receiving.reentered) return
      receiving.reentered = true
      if (state === `predicate unsubscribes target`) {
        subscription.unsubscribe()
        receiving.retired = true
      } else if (state === `predicate reads snapshot`)
        subscription.requestSnapshot({})
      else if (state === `predicate reads limited snapshot`)
        subscription.requestLimitedSnapshot({ orderBy, limit: count })
    }
    try {
      if (state === `predicate reads limited snapshot`)
        subscription.setOrderByIndex(
          source.createIndex((row) => row.value, { indexType: BTreeIndex }),
        )
      if (state === `buffer replacement rows`) subscription.requestSnapshot({})
      armed = true
      try {
        if (state === `empty ready notification`) operations.markReady()
        else {
          operations.begin()
          if (state === `buffer replacement rows`) operations.truncate()
          for (let index = 0; index < count; index++)
            operations.write({
              type: `insert`,
              value: {
                id: `emit-${index}`,
                value: base + index,
                gate: {
                  get accept() {
                    if (state.startsWith(`predicate `)) reenter()
                    return state !== `exclude source rows`
                  },
                },
              },
            })
          operations.commit()
        }
      } catch (error) {
        actionError = error === failure ? `own Error` : `other Error`
      }
      await flush()
      const actionSpans = spans.filter(
        (span) => span.operation === `emitEvents` && span.phase === `action`,
      )
      if (state === `buffer replacement rows`) {
        receiving.held =
          loads === 2 &&
          transport.isPending() &&
          subscription.pendingTruncateReplacement !== undefined
        phase = `completion`
        transport.resolve()
        await flush()
      }
      const nested = spans.some(
        (span) =>
          span.operation ===
            (state === `predicate reads limited snapshot`
              ? `requestLimitedSnapshot`
              : `requestSnapshot`) &&
          span.callbackSizes.some((size) => size > 0),
      )
      const hasAction = actionSpans.length > 0
      const reached =
        hasAction &&
        (state === `empty ready notification`
          ? source.status === `ready` &&
            actionSpans.some((span) => span.inputLength === 0)
          : state === `buffer replacement rows`
            ? receiving.held
            : state === `earlier subscriber unsubscribes target`
              ? receiving.earlierEntered && receiving.retired
              : state === `predicate unsubscribes target` ||
                  state === `callback unsubscribes target`
                ? receiving.retired
                : state.startsWith(`predicate reads`)
                  ? receiving.reentered && nested
                  : source.size === count)
      observe(`emit trace`, { spans, actionError, unattributedCallbacks })
      if (reached) observe(`reach`, state)
    } finally {
      armed = false
      transport.resolve()
      emitSpy.mockRestore()
      snapshotSpy.mockRestore()
      limitedSpy.mockRestore()
      subscription.unsubscribe()
      earlier?.unsubscribe()
      await source.cleanup()
    }
  },
  check({ requiredState }, trace, expected) {
    const actual = trace.find(({ checkpoint }) => checkpoint === `emit trace`)
      ?.value as EmitResultObservation | undefined
    if (!actual || !Array.isArray(actual.spans))
      return violation(
        `emit result`,
        `The delivery trace is missing.`,
        emitResultLaw,
      )
    const emits = actual.spans.filter(
      ({ operation }) => operation === `emitEvents`,
    )
    for (const span of emits) {
      const forwarded = span.callbackSizes.length > 0
      if (
        span.outcome.kind === `throw`
          ? expected.throwOrigin !== `direct callback` ||
            !span.outcome.ownError ||
            !forwarded
          : span.outcome.kind !== `boolean` || span.outcome.value !== forwarded
      )
        return violation(
          `emit result`,
          `The result does not describe this invocation's own synchronous delivery.`,
          emitResultLaw,
          {
            actual: span,
            expected: {
              forwarded,
              throwOrigin: expected.throwOrigin,
            },
          },
        )
    }
    const action = emits.filter(({ phase }) => phase === `action`)
    if (
      action.length === 0 ||
      action.some(({ callbackSizes }) => callbackSizes.length > 0) !==
        expected.forwardsDuringAction ||
      action.some(({ outcome }) => outcome.kind === `throw`) !==
        (expected.throwOrigin === `direct callback`) ||
      actual.actionError !==
        (expected.throwOrigin === `direct callback` ? `own Error` : `none`)
    )
      return violation(
        `emit scenario`,
        `The authored receiving cut did not preserve its forwarding or error outcome.`,
        emitResultLaw,
        { expected, actual },
      )
    // These are receiving-path premises for this production driver. A different
    // valid completion route needs its own instrumentation, not a new product
    // requirement that every publication call this particular method.
    if (
      actual.unattributedCallbacks !== 0 ||
      (expected.forwardsOnCompletion &&
        !emits.some(
          ({ phase, callbackSizes }) =>
            phase === `completion` && callbackSizes.length > 0,
        ))
    )
      return violation(
        `emit receiving path`,
        `The receiving operation did not use the instrumented delivery route.`,
        emitResultReachLaw,
      )
    return trace.some(
      ({ checkpoint, value }) =>
        checkpoint === `reach` && value === requiredState,
    )
      ? pass
      : violation(
          `emit reach`,
          `The history did not enter its authored delivery cut.`,
          emitResultReachLaw,
        )
  },
  calibrations: [
    ...emitResultConstructions.map(({ name }) => ({
      name: `${name}: rejects missing delivery reach`,
      law: emitResultReachLaw,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
    {
      name: `rejects a sibling callback's cached exception`,
      law: emitResultLaw,
      history: { constructed: `callback throws/0` },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) => {
          if (entry.checkpoint !== `emit trace`) return entry
          const observation = entry.value as EmitResultObservation
          const direct = observation.spans.find(
            ({ operation, outcome }) =>
              operation === `emitEvents` && outcome.kind === `throw`,
          )!
          return {
            ...entry,
            value: {
              ...observation,
              spans: [...observation.spans, { ...direct, callbackSizes: [] }],
            },
          }
        }),
    },
  ],
})

/**
 * An abort ends a subset load for core, and it can arrive during the adapter's
 * own startup. Two reentrant points exist before `requestSnapshot` returns:
 * the adapter's `loadSubset` call, and the `loadingSubset` status listener that
 * runs while core observes the adapter's pending promise. The law fixes what
 * the subscription shows after such an abort: it holds no readiness, reports no
 * `loadSubset:error`, and no `loadingSubset` follows the abort. Without an
 * abort, the same ordinary load holds `loadingSubset` until it settles, and a
 * rejection, including a synchronous throw that core turns into a rejection,
 * reports its own Error once. The rule for the control and the abort is one
 * law: readiness and the error end at settlement, or at the abort when it comes
 * first.
 *
 * The grammar is the cross product of the reentrant point and the adapter's
 * outcome, restricted to legal pairs: a status listener sees only a pending
 * promise. The driver records one ordered log of the abort marker, status
 * changes, and errors, together with the status at the synchronous return and
 * after settlement. The model predicts those observations from the phase and
 * outcome alone. The check compares them, and it does not judge the
 * `requestSnapshot` return value, which the law does not promise.
 */
const abortStartupLaw = `A subset load holds subscription readiness until it settles or core aborts it, whichever comes first. A rejection of a load that core has not aborted reports its own Error once. An aborted load reports no error, and no loadingSubset status follows its abort.`
const abortStartupReachLaw = `Each constructed startup history enters its selected boundary: the adapter's loadSubset call, the loadingSubset listener, or ordinary settlement without an abort.`
const abortStartupStates = [
  `no abort: resolve`,
  `no abort: reject`,
  `no abort: throw`,
  `adapter abort: true`,
  `adapter abort: throw`,
  `adapter abort: resolve`,
  `adapter abort: reject`,
  `listener abort: resolve`,
  `listener abort: reject`,
] as const
type AbortStartupState = (typeof abortStartupStates)[number]
type AbortStartupPhase = `none` | `adapter` | `listener`
type AbortStartupOutcome = `true` | `throw` | `resolve` | `reject`
type AbortStartupShape = {
  phase: AbortStartupPhase
  outcome: AbortStartupOutcome
}
const abortStartupShapes: Record<AbortStartupState, AbortStartupShape> = {
  [`no abort: resolve`]: { phase: `none`, outcome: `resolve` },
  [`no abort: reject`]: { phase: `none`, outcome: `reject` },
  [`no abort: throw`]: { phase: `none`, outcome: `throw` },
  [`adapter abort: true`]: { phase: `adapter`, outcome: `true` },
  [`adapter abort: throw`]: { phase: `adapter`, outcome: `throw` },
  [`adapter abort: resolve`]: { phase: `adapter`, outcome: `resolve` },
  [`adapter abort: reject`]: { phase: `adapter`, outcome: `reject` },
  [`listener abort: resolve`]: { phase: `listener`, outcome: `resolve` },
  [`listener abort: reject`]: { phase: `listener`, outcome: `reject` },
}
type AbortStartupHistory = { state: AbortStartupState; id: number }
type AbortStartupSettled = { status: string; events: Array<string> }
type AbortStartupExpected = {
  synchronousReturn: string
  settled: string
  errors: Array<string>
  loadingAfterAbort: boolean
}
const abortStartupConstructions = abortStartupStates.flatMap((state) =>
  Array.from({ length: 3 }, (_, index) => ({
    name: `${state}/${index}`,
    enters: [state],
    build(sample: AbortStartupHistory): AbortStartupHistory {
      return { state, id: sample.id }
    },
  })),
)
function withSettledLog(
  trace: ReadonlyArray<Observation>,
  edit: (settled: AbortStartupSettled) => AbortStartupSettled,
): ReadonlyArray<Observation> {
  return trace.map((entry) =>
    entry.checkpoint === `settled`
      ? { ...entry, value: edit(entry.value as AbortStartupSettled) }
      : entry,
  )
}
oracleProperty({
  id: `subscription-reentrancy.abort-startup`,
  law: {
    statement: abortStartupLaw,
    authority: `Glossary abort entry: "When core aborts a subset load, that load is over for core: its later outcome decides nothing, holds no readiness, and no replay waits for it." ARCHITECTURE.md, Replay participants and failure: "an abort ends the load: publication and readiness stop waiting for it at once, whether the source settles it promptly or late, and its later outcome decides nothing." The lifecycle grammar header states the same rule as a maintainer decision (an abort ends the load). Control clause: subscription-reentrancy.acquisition-error-option, whose authority is SubscribeChangesOptions.onLoadSubsetError with the LoadSubsetFn literal-true, Promise, and throw-as-rejection contract.`,
    limits: `One direct on-demand subscription with one explicit snapshot, one numeric predicate, and an empty source. The abort comes from the adapter's loadSubset call or from the loadingSubset status listener; no replay, cleanup, unsubscribe, or second request is modeled. The requestSnapshot return value is not judged. Readiness is judged at the synchronous return, which "at once" requires also when the loadingSubset status listener aborts. No claim covers a late source write after an abort.`,
  },
  owns: [
    `src/collection/subscription.ts#CollectionSubscription.requestSnapshot`,
    `src/collection/subscription.ts#CollectionSubscription.observeLoadSubsetResult`,
    `src/collection/subscription.ts#onAbortBeforeSettled`,
  ],
  histories: {
    arbitrary: fc.record({
      state: fc.constantFrom(...abortStartupStates),
      id: fc.integer({ min: -100, max: 100 }),
    }),
    runs: 12,
    fixedSeeds: [20261201],
    states: abortStartupStates,
    constructed: abortStartupConstructions,
  },
  resolve: ({ state, id }) => ({
    ...abortStartupShapes[state],
    id,
    requiredState: state,
  }),
  model({ phase, outcome }): AbortStartupExpected {
    const rejected = outcome === `reject` || outcome === `throw`
    // Without an abort, a pending load, or a synchronous throw that core turns
    // into a rejection, holds loadingSubset until it settles.
    if (phase === `none`)
      return {
        synchronousReturn: `loadingSubset`,
        settled: `ready`,
        errors: rejected ? [`own`] : [],
        loadingAfterAbort: false,
      }
    return {
      synchronousReturn: `ready`,
      settled: `ready`,
      errors: [],
      loadingAfterAbort: false,
    }
  },
  async driver({ phase, outcome, id }, observe) {
    const controller = new AbortController()
    const transport = createDeferred<void>()
    const failure = new Error(`Startup failed for ${id}`)
    const events: Array<string> = []
    let loads = 0
    let abortedBy: AbortStartupPhase | undefined
    // The driver aborts at most once; the first reentrant point wins.
    const abort = (by: AbortStartupPhase) => {
      if (controller.signal.aborted) return
      abortedBy = by
      events.push(`abort`)
      controller.abort()
    }
    const source = createCollection<{ id: number }>({
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      gcTime: Infinity,
      sync: {
        sync({ markReady }) {
          markReady()
          return {
            loadSubset() {
              loads++
              if (phase === `adapter`) abort(`adapter`)
              if (outcome === `true`) return true
              if (outcome === `throw`) throw failure
              return transport.promise
            },
          }
        },
      },
    })
    const subscription = source.subscribeChanges(() => {}, {
      includeInitialState: false,
    })
    subscription.on(`status:change`, ({ status }) => {
      events.push(`status:${status}`)
      if (phase === `listener` && status === `loadingSubset`) abort(`listener`)
    })
    subscription.on(`loadSubset:error`, ({ error }) => {
      events.push(error === failure ? `error:own` : `error:other`)
    })
    try {
      subscription.requestSnapshot({
        where: new Func(`eq`, [new PropRef([`id`]), new Value(id)]),
        signal: controller.signal,
      })
      observe(`synchronous return`, { status: subscription.status })
      if (outcome === `reject`) transport.reject(failure)
      else transport.resolve()
      await flush()
      await flush()
      observe(`settled`, {
        status: subscription.status,
        events: [...events],
      } satisfies AbortStartupSettled)
      if (loads === 1)
        observe(
          `reach`,
          `${abortedBy ? `${abortedBy} abort` : `no abort`}: ${outcome}`,
        )
    } finally {
      subscription.unsubscribe()
      if (transport.isPending()) transport.resolve()
      await source.cleanup()
    }
  },
  check({ requiredState }, trace, expected) {
    const returned = trace.find(
      ({ checkpoint }) => checkpoint === `synchronous return`,
    )?.value as { status: string } | undefined
    const settled = trace.find(({ checkpoint }) => checkpoint === `settled`)
      ?.value as AbortStartupSettled | undefined
    const events = settled?.events ?? []
    const abortAt = events.indexOf(`abort`)
    if (returned?.status !== expected.synchronousReturn)
      return violation(
        `synchronous return`,
        `The subscription's readiness at the synchronous return disagrees with the abort law.`,
        abortStartupLaw,
        { expected: expected.synchronousReturn, actual: returned?.status },
      )
    if (settled?.status !== expected.settled)
      return violation(
        `settled`,
        `The subscription's readiness after settlement disagrees with the abort law.`,
        abortStartupLaw,
        { expected: expected.settled, actual: settled?.status },
      )
    const errors = events
      .filter((event) => event.startsWith(`error:`))
      .map((event) => event.slice(`error:`.length))
    if (JSON.stringify(errors) !== JSON.stringify(expected.errors))
      return violation(
        `settled`,
        `The load reported an error that the abort law does not permit, or dropped the error of a load it did not abort.`,
        abortStartupLaw,
        { expected: expected.errors, actual: errors },
      )
    const loadingAfterAbort =
      abortAt !== -1 &&
      events.slice(abortAt + 1).includes(`status:loadingSubset`)
    if (loadingAfterAbort !== expected.loadingAfterAbort)
      return violation(
        `settled`,
        `A loadingSubset status followed the abort of its load.`,
        abortStartupLaw,
        { expected: expected.loadingAfterAbort, actual: loadingAfterAbort },
      )
    return trace.some(
      ({ checkpoint, value }) =>
        checkpoint === `reach` && value === requiredState,
    )
      ? pass
      : violation(
          `startup abort reach`,
          `The history did not enter its selected startup boundary.`,
          abortStartupReachLaw,
        )
  },
  calibrations: [
    {
      name: `adapter abort: resolve/0: rejects a loading status after its abort`,
      law: abortStartupLaw,
      history: { constructed: `adapter abort: resolve/0` },
      corrupt: (trace) =>
        withSettledLog(trace, (settled) => ({
          ...settled,
          events: [...settled.events, `status:loadingSubset`],
        })),
    },
    {
      name: `no abort: reject/0: rejects a dropped own error`,
      law: abortStartupLaw,
      history: { constructed: `no abort: reject/0` },
      corrupt: (trace) =>
        withSettledLog(trace, (settled) => ({
          ...settled,
          events: settled.events.filter((event) => !event.startsWith(`error:`)),
        })),
    },
    ...abortStartupConstructions.map(({ name }) => ({
      name: `${name}: rejects missing startup-boundary reach`,
      law: abortStartupReachLaw,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
  ],
})

/**
 * A loading-status listener can unsubscribe the subscription that is telling
 * it about the load. Unsubscribe ends delivery at once: no listener, neither a
 * later listener of the same event nor a generic `status:change` listener,
 * receives a status event after the teardown begins, also when the abandoned
 * load later settles. The subscription leaves its Collection before
 * `requestSnapshot` returns. Its accepted acquisition is released once. An
 * `unloadSubset` that throws is an adapter bug: the subscription reports that
 * error uncaught, once and asynchronously, and the error fails nothing, so
 * `requestSnapshot` does not throw it (the lifecycle oracle's release law).
 *
 * The grammar crosses the listener that unsubscribes (generic `status:change`
 * or specific `status:loadingSubset`), a clean or throwing release, and a load
 * that resolves or rejects after the teardown. The driver records status
 * events that any listener receives after the teardown began, the subscriber
 * count and release count at the synchronous return, and uncaught microtask
 * errors after settlement. The model predicts them from the release kind
 * alone. No replay, restart, or second request is modeled.
 */
const listenerTeardownListeners = [
  `status:change`,
  `status:loadingSubset`,
] as const
const listenerTeardownReleases = [`clean`, `throw`] as const
type ListenerTeardownHistory = {
  listener: (typeof listenerTeardownListeners)[number]
  release: (typeof listenerTeardownReleases)[number]
  settlement: `resolve` | `reject`
  id: number
}
const listenerTeardownState = ({
  listener,
  release,
}: Pick<ListenerTeardownHistory, `listener` | `release`>) =>
  `${listener} listener unsubscribes with ${release} release`
const listenerTeardownCells = listenerTeardownListeners.flatMap((listener) =>
  listenerTeardownReleases.map((release) => ({ listener, release })),
)
const listenerTeardownLaw = `A loading-status listener that unsubscribes ends status delivery to every listener at once; the subscription leaves its Collection, releases its acquisition once, and reports a release failure uncaught once without failing the request.`
const requiredListenerTeardown = new WeakMap<ListenerTeardownHistory, string>()
const listenerTeardownConstructions = listenerTeardownCells.flatMap((cell) =>
  Array.from({ length: 3 }, (_, index) => ({
    name: `${listenerTeardownState(cell)}/${index}`,
    enters: [listenerTeardownState(cell)],
    build(sample: ListenerTeardownHistory): ListenerTeardownHistory {
      const history = { ...sample, ...cell }
      requiredListenerTeardown.set(history, listenerTeardownState(cell))
      return history
    },
  })),
)
type ListenerTeardownReturn = {
  threw: boolean
  eventsAfterTeardown: Array<string>
  subscribers: number
  releases: number
}
type ListenerTeardownSettled = {
  eventsAfterTeardown: Array<string>
  uncaught: Array<string>
}
oracleProperty({
  id: `subscription-reentrancy.loading-listener-teardown`,
  law: {
    statement: listenerTeardownLaw,
    authority: `The subscription ownership law of this file (a callback that retires its subscription releases an accepted acquisition once); the lifecycle oracle's release law (collection-subscription-lifecycle-oracle.test.ts header: an unloadSubset that throws is reported uncaught, once, and fails nothing); the status-delivery contract of the fixed CollectionSubscription status tests on main (unsubscribing from a loading listener stops status delivery).`,
    limits: `One direct on-demand subscription with one explicit snapshot whose load is pending when the loadingSubset status is delivered. The generic or specific listener unsubscribes; the release is clean or throws; the load resolves or rejects after teardown. No replay, restart, cleanup, or second request.`,
  },
  owns: [
    `src/collection/subscription.ts#CollectionSubscription.setStatus`,
    `src/collection/subscription.ts#CollectionSubscription.unsubscribe`,
  ],
  histories: {
    arbitrary: fc.record({
      listener: fc.constantFrom(...listenerTeardownListeners),
      release: fc.constantFrom(...listenerTeardownReleases),
      settlement: fc.constantFrom(`resolve` as const, `reject` as const),
      id: fc.integer({ min: -100, max: 100 }),
    }),
    runs: 12,
    fixedSeeds: [20261210],
    states: listenerTeardownCells.map(listenerTeardownState),
    constructed: listenerTeardownConstructions,
  },
  resolve: (history) => ({
    ...history,
    requiredState: requiredListenerTeardown.get(history),
  }),
  model: ({ release }) => ({
    returned: {
      threw: false,
      eventsAfterTeardown: [],
      subscribers: 0,
      releases: 1,
    } satisfies ListenerTeardownReturn,
    settled: {
      eventsAfterTeardown: [],
      uncaught: release === `throw` ? [`release failure`] : [],
    } satisfies ListenerTeardownSettled,
  }),
  async driver({ listener, release, settlement, id }, observe) {
    const transport = createDeferred<void>()
    void transport.promise.catch(() => {})
    const releaseFailure = new Error(`release failed during status callback`)
    let releases = 0
    const uncaught = captureMicrotaskErrors()
    const collection = createCollection<{ id: number }>({
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      gcTime: Infinity,
      sync: {
        sync({ markReady }) {
          markReady()
          return {
            loadSubset: () => transport.promise,
            unloadSubset: () => {
              releases++
              if (release === `throw`) throw releaseFailure
            },
          }
        },
      },
    })
    const subscription = collection.subscribeChanges(() => {}, {
      includeInitialState: false,
    })
    const eventsAfterTeardown: Array<string> = []
    // Set by a callback, which control-flow narrowing does not see.
    let teardownStarted = false as boolean
    const record = (kind: string) => (event: { status: string }) => {
      if (teardownStarted) eventsAfterTeardown.push(`${kind}:${event.status}`)
    }
    if (listener === `status:change`)
      subscription.on(`status:change`, ({ status }) => {
        if (status !== `loadingSubset` || teardownStarted) return
        teardownStarted = true
        subscription.unsubscribe()
      })
    else
      subscription.on(`status:loadingSubset`, () => {
        if (teardownStarted) return
        teardownStarted = true
        subscription.unsubscribe()
      })
    // Recorders registered after the unsubscribing listener must not hear the
    // interrupted event or any later one.
    subscription.on(listener, record(listener))
    subscription.on(`status:change`, record(`status:change`))
    subscription.on(`status:ready`, record(`status:ready`))
    try {
      let threw = false
      try {
        subscription.requestSnapshot({
          where: new Func(`eq`, [new PropRef([`id`]), new Value(id)]),
          optimizedOnly: false,
        })
      } catch {
        threw = true
      }
      observe(`synchronous return`, {
        threw,
        eventsAfterTeardown: [...eventsAfterTeardown],
        subscribers: collection.subscriberCount,
        releases,
      } satisfies ListenerTeardownReturn)
      if (settlement === `resolve`) transport.resolve()
      else transport.reject(new Error(`abandoned load failed`))
      await flush()
      await flush()
      observe(`settled`, {
        eventsAfterTeardown: [...eventsAfterTeardown],
        uncaught: uncaught.errors.map((error) =>
          error === releaseFailure ? `release failure` : String(error),
        ),
      } satisfies ListenerTeardownSettled)
      if (teardownStarted && releases === 1)
        observe(`reach`, listenerTeardownState({ listener, release }))
    } finally {
      uncaught.restore()
      if (transport.isPending()) transport.resolve()
      await collection.cleanup()
    }
  },
  check({ requiredState }, trace, expected) {
    for (const checkpoint of [`synchronous return`, `settled`] as const) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      const wanted =
        checkpoint === `settled` ? expected.settled : expected.returned
      if (JSON.stringify(actual) !== JSON.stringify(wanted))
        return violation(
          checkpoint,
          `The loading-listener teardown delivered a status, kept its subscriber, or misreported its release.`,
          listenerTeardownLaw,
          { expected: wanted, actual },
        )
    }
    return !requiredState ||
      trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `reach` && value === requiredState,
      )
      ? pass
      : violation(
          `listener teardown reach`,
          `The history did not unsubscribe from its selected loading listener.`,
          listenerTeardownLaw,
        )
  },
  calibrations: [
    {
      name: `rejects a status delivered after teardown`,
      law: listenerTeardownLaw,
      history: {
        constructed: `${listenerTeardownState({ listener: `status:loadingSubset`, release: `clean` })}/0`,
      },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `synchronous return`
            ? {
                ...entry,
                value: {
                  ...(entry.value as ListenerTeardownReturn),
                  eventsAfterTeardown: [`status:loadingSubset:loadingSubset`],
                },
              }
            : entry,
        ),
    },
    {
      name: `rejects a release failure that is not reported`,
      law: listenerTeardownLaw,
      history: {
        constructed: `${listenerTeardownState({ listener: `status:change`, release: `throw` })}/0`,
      },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `settled`
            ? {
                ...entry,
                value: {
                  ...(entry.value as ListenerTeardownSettled),
                  uncaught: [],
                },
              }
            : entry,
        ),
    },
    ...listenerTeardownConstructions.map(({ name }) => ({
      name: `${name}: rejects missing teardown reach`,
      law: listenerTeardownLaw,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
  ],
})

/**
 * The adapter's own `loadSubset` call can reenter the subscription that made
 * the request. Whatever the reentry does, logical demand and physical
 * acquisition stay aligned:
 *
 * - `requestSnapshot` does not throw, whatever the adapter returns or throws.
 *   A synchronous throw is a rejection (maintainer decision): it starts the
 *   acquisition, as a rejected Promise does.
 * - A reentry that retires the target demand (release-self, unsubscribe,
 *   cleanup) or replaces its sync-run state (truncate) aborts the target's
 *   signal and gives the adapter one unload for a started acquisition. Cleanup
 *   during the call retires the sync run before the acquisition starts, so it
 *   gives no unload (glossary "acquisition release"). An abort of the
 *   caller's own signal aborts the target without unloading it.
 * - Releasing a peer demand unloads that peer only.
 * - An abort ends the load (glossary "abort"; the lifecycle grammar's
 *   maintainer decision): it holds no readiness and reports no error. A
 *   retired target reports nothing either. Otherwise a throw or rejection
 *   reports its own error once, and a pending or failed load shows
 *   `loadingSubset` until it settles.
 * - Truncate during the call makes the old acquisition obsolete, and the
 *   queued replacement owns the loading interval until its setup and work
 *   finish. Every start retains logical demand, also one that throws, so the
 *   replay reacquires the target with a fresh signal (ARCHITECTURE law 9).
 *
 * The grammar is the full product of the adapter's outcome (literal true,
 * synchronous throw, resolve, reject) and its reentry (none, abort-self,
 * truncate, release-self, release-peer, unsubscribe, cleanup), the start cells
 * of the lifecycle boundary matrix. The driver records the synchronous return
 * and, after settlement, signals, unloads, errors, and status changes. The
 * model predicts them from the outcome and reentry alone.
 */
const adapterCallState = (outcome: StartOutcome, reentry: StartReentry) =>
  `${outcome} × ${reentry}`
const adapterCallCells = startOutcomes.flatMap((outcome) =>
  startReentries.map((reentry) => ({ outcome, reentry })),
)
type AdapterCallHistory = {
  outcome: StartOutcome
  reentry: StartReentry
  id: number
}
type AdapterCallReturn = {
  threw: boolean
  truncateStatus?: { atTruncate?: string; afterReturn: string; loads: number }
}
type AdapterCallSettled = {
  targetAborted: boolean
  targetUnloads: number
  peerUnloads: number
  errors: Array<string>
  statuses: Array<string>
  reacquisition?: { loads: number; fresh: boolean; aborted: boolean }
}
const adapterCallLaw = `A loadSubset call that reenters its subscription keeps logical demand and physical acquisition aligned: the request does not throw, a retired or replaced target is aborted and unloaded once, a peer release unloads only the peer, an aborted or retired load reports nothing and holds no readiness, and a truncate's replay reacquires the target.`
const requiredAdapterCall = new WeakMap<AdapterCallHistory, string>()
const adapterCallConstructions = adapterCallCells.flatMap(
  ({ outcome, reentry }) =>
    Array.from({ length: 2 }, (_, index) => ({
      name: `${adapterCallState(outcome, reentry)}/${index}`,
      enters: [adapterCallState(outcome, reentry)],
      build(sample: AdapterCallHistory): AdapterCallHistory {
        const history = { ...sample, outcome, reentry }
        requiredAdapterCall.set(history, adapterCallState(outcome, reentry))
        return history
      },
    })),
)
oracleProperty({
  id: `subscription-reentrancy.adapter-call-ownership`,
  law: {
    statement: adapterCallLaw,
    authority: `The shared lifecycle grammar header (collection-subscription-lifecycle-grammar-oracle.ts): demand retirement releases its acquisition lease once, and an abort ends the load (maintainer decision); glossary "abort" and "acquisition release"; a synchronous throw is a rejection (maintainer decision, LoadSubsetFn contract); ARCHITECTURE.md normative law 9 for the truncate replacement.`,
    limits: `One direct on-demand subscription with an empty source, one target snapshot request, and for release-peer one earlier peer request whose adapter call returns true. The reentry runs once, inside the target's first loadSubset call. The truncate status is judged at its synchronous cut; other cells judge status changes only after settlement. No restart, second truncate, or late source write.`,
  },
  owns: [
    `src/collection/subscription.ts#CollectionSubscription.requestSnapshot`,
    `src/collection/subscription.ts#CollectionSubscription.releaseAcquisition`,
    `src/collection/subscription.ts#CollectionSubscription.observeLoadSubsetResult`,
  ],
  histories: {
    arbitrary: fc.record({
      outcome: fc.constantFrom(...startOutcomes),
      reentry: fc.constantFrom(...startReentries),
      id: fc.integer({ min: -100, max: 100 }),
    }),
    runs: 28,
    fixedSeeds: [20261210],
    states: adapterCallCells.map(({ outcome, reentry }) =>
      adapterCallState(outcome, reentry),
    ),
    constructed: adapterCallConstructions,
  },
  resolve: (history) => ({
    ...history,
    requiredState: requiredAdapterCall.get(history),
  }),
  model({ outcome, reentry }) {
    const targetWasReleased =
      reentry === `release-self` ||
      reentry === `truncate` ||
      reentry === `unsubscribe` ||
      reentry === `cleanup`
    const targetStarted = reentry !== `cleanup`
    const fails = outcome === `throw` || outcome === `reject`
    const decides = !targetWasReleased && reentry !== `abort-self`
    return {
      returned: {
        threw: false,
        ...(reentry === `truncate`
          ? {
              truncateStatus: {
                atTruncate: `loadingSubset`,
                afterReturn: `loadingSubset`,
                loads: 1,
              },
            }
          : {}),
      } satisfies AdapterCallReturn,
      settled: {
        targetAborted: targetWasReleased || reentry === `abort-self`,
        targetUnloads: Number(targetStarted && targetWasReleased),
        peerUnloads: Number(reentry === `release-peer`),
        errors: fails && decides ? [`own`] : [],
        statuses:
          reentry === `truncate` || (outcome !== `return` && decides)
            ? [`loadingSubset`, `ready`]
            : [],
        ...(reentry === `truncate`
          ? { reacquisition: { loads: 2, fresh: true, aborted: false } }
          : {}),
      } satisfies AdapterCallSettled,
    }
  },
  async driver({ outcome, reentry, id }, observe) {
    const targetWhere = new Func(`eq`, [new PropRef([`id`]), new Value(id)])
    const peerWhere = new Func(`eq`, [
      new PropRef([`id`]),
      new Value(id + 1000),
    ])
    const failure = new Error(`target load failed`)
    const pending = createDeferred<void>()
    // A reentrant release can stop the subscription observing this Promise.
    void pending.promise.catch(() => {})
    const loads: Array<LoadSubsetOptions> = []
    const unloads: Array<LoadSubsetOptions> = []
    const errors: Array<string> = []
    const statuses: Array<string> = []
    const controller = new AbortController()
    // Set by a callback, which control-flow narrowing does not see.
    let didReenter = false as boolean
    let statusAtTruncate: string | undefined
    let truncate!: () => void
    let runReentry = () => {}
    const collection = createOnDemandCollection<{ id: number }>({
      sync: {
        sync: (operations) => {
          truncate = () => {
            operations.begin()
            operations.truncate()
            operations.commit()
          }
          operations.markReady()
          return {
            loadSubset: (options) => {
              loads.push(options)
              if (options.where === peerWhere) return true
              if (didReenter) return true
              didReenter = true
              runReentry()
              if (outcome === `throw`) throw failure
              if (outcome === `return`) return true
              return pending.promise
            },
            unloadSubset: (options) => unloads.push(options),
          }
        },
      },
    })
    const subscription = collection.subscribeChanges(() => {}, {
      includeInitialState: false,
    })
    subscription.on(`loadSubset:error`, ({ error }) =>
      errors.push(error === failure ? `own` : `other`),
    )
    subscription.on(`status:change`, ({ status }) => statuses.push(status))
    try {
      if (reentry === `release-peer`)
        subscription.requestSnapshot({ where: peerWhere })
      runReentry = () => {
        if (reentry === `abort-self`) controller.abort()
        else if (reentry === `truncate`) {
          truncate()
          statusAtTruncate = subscription.status
        } else if (reentry === `release-self`)
          subscription.releaseSnapshot(targetWhere)
        else if (reentry === `release-peer`)
          subscription.releaseSnapshot(peerWhere)
        else if (reentry === `unsubscribe`) subscription.unsubscribe()
        else if (reentry === `cleanup`) void collection.cleanup()
      }
      let threw = false
      try {
        subscription.requestSnapshot({
          where: targetWhere,
          signal: controller.signal,
        })
      } catch {
        threw = true
      }
      observe(`synchronous return`, {
        threw,
        ...(reentry === `truncate`
          ? {
              truncateStatus: {
                atTruncate: statusAtTruncate,
                afterReturn: subscription.status,
                loads: loads.length,
              },
            }
          : {}),
      } satisfies AdapterCallReturn)
      const targetLoad = loads.find(({ where }) => where === targetWhere)
      const peerLoad = loads.find(({ where }) => where === peerWhere)
      if (outcome === `resolve`) pending.resolve()
      if (outcome === `reject`) pending.reject(failure)
      await flush()
      await flush()
      const later = loads.slice(1).filter(({ where }) => where === targetWhere)
      observe(`settled`, {
        targetAborted: targetLoad?.signal?.aborted === true,
        targetUnloads: unloads.filter((options) => options === targetLoad)
          .length,
        peerUnloads: unloads.filter((options) => options === peerLoad).length,
        errors: [...errors],
        statuses: [...statuses],
        ...(reentry === `truncate`
          ? {
              reacquisition: {
                loads: loads.length,
                fresh: later.length === 1 && later[0] !== targetLoad,
                aborted: later[0]?.signal?.aborted === true,
              },
            }
          : {}),
      } satisfies AdapterCallSettled)
      if (didReenter) observe(`reach`, adapterCallState(outcome, reentry))
    } finally {
      if (pending.isPending()) pending.resolve()
      subscription.unsubscribe()
      await collection.cleanup()
    }
  },
  check({ requiredState }, trace, expected) {
    for (const checkpoint of [`synchronous return`, `settled`] as const) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      const wanted =
        checkpoint === `settled` ? expected.settled : expected.returned
      if (JSON.stringify(actual) !== JSON.stringify(wanted))
        return violation(
          checkpoint,
          `A reentrant adapter call left logical demand and physical acquisition misaligned.`,
          adapterCallLaw,
          { expected: wanted, actual },
        )
    }
    return !requiredState ||
      trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `reach` && value === requiredState,
      )
      ? pass
      : violation(
          `adapter call reach`,
          `The history did not reenter from its selected adapter call.`,
          adapterCallLaw,
        )
  },
  calibrations: [
    {
      // Main's behavior before the abort decision: the aborted load still
      // showed loadingSubset until it settled.
      name: `rejects readiness held by a load aborted during its adapter call`,
      law: adapterCallLaw,
      history: {
        constructed: `${adapterCallState(`resolve`, `abort-self`)}/0`,
      },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `settled`
            ? {
                ...entry,
                value: {
                  ...(entry.value as AdapterCallSettled),
                  statuses: [`loadingSubset`, `ready`],
                },
              }
            : entry,
        ),
    },
    {
      name: `rejects a second unload of a released target`,
      law: adapterCallLaw,
      history: {
        constructed: `${adapterCallState(`resolve`, `release-self`)}/0`,
      },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `settled`
            ? {
                ...entry,
                value: {
                  ...(entry.value as AdapterCallSettled),
                  targetUnloads: 2,
                },
              }
            : entry,
        ),
    },
    ...adapterCallConstructions.map(({ name }) => ({
      name: `${name}: rejects missing adapter-call reach`,
      law: adapterCallLaw,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
  ],
})
