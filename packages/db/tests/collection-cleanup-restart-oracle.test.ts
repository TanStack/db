/**
 * # When does cleanup become observable?
 *
 * This oracle owns the promise of when a Collection's cleanup becomes
 * observable, checked on its status, subscribers, dependents and cleanup
 * promise at cleanup start, at terminal publication and at settlement. It
 * owns `CollectionImpl.cleanup`, `src/collection/lifecycle.ts`,
 * `src/query/pooled-live-query.ts` and `createEffect`.
 *
 * ```ts
 * collection.cleanup()                     // → rejects while a live query or Effect reads the Collection
 * collection.cleanup({ dependents: true }) // → ends every dependent, then settles once all ends and the cleanup settled
 *                                          // → rejects with one of the failures, when any end or the cleanup failed
 * collection.status                        // → the prior status at cleanup start; 'cleaned-up' only after adapter cleanup settles
 * collection.preload()                     // → starts a new sync run only after terminal publication
 * ```
 *
 * Authority comes from the public `Collection.cleanup()` contract and the
 * cleanup and cleanup-start terms in the contributing glossary. Public cleanup
 * first checks admission: it rejects while a live query or Effect reads the
 * Collection, and `cleanup({ dependents: true })` first cleans up each such
 * live query, with its own dependents, and disposes each such Effect. A direct
 * subscription is not refused: it survives cleanup and asks for data again in
 * the next sync run. `collection.subscribers` lists all three kinds. The
 * boundary histories below drive internal teardown, which bypasses that check,
 * as a retiring facade does. Cleanup has two boundaries. Cleanup start synchronously closes restart admission and
 * puts dependent live queries in terminal error while marking dependent Effects
 * disposed. Cleanup settlement publishes `cleaned-up` and settles the public
 * cleanup promise only after adapter cleanup settles. Cleanup start is internal;
 * it is not a Collection status and does not prove that adapter resources have
 * been released.
 *
 * The three-cut history grammar starts with a ready or loading source. Selected
 * histories add a live-query or Effect dependent. It invokes cleanup, holds
 * adapter cleanup, checks the cleanup-start observation, releases the adapter,
 * observes terminal `cleaned-up` publication, and checks the later
 * cleanup-Promise settlement.
 * Adjacent histories re-enter start or preload from abort and
 * release callbacks, request nested cleanup, reject adapter cleanup, throw
 * from cleanup-start observers, or register observers during active cleanup.
 * The late live-query history places the cleaning source before and after a
 * healthy source. Terminal setup must retain no partial source ownership.
 * A repeated-source history also proves one live query enters terminal error
 * once when two lexical aliases depend on the same Collection.
 * Errored eager and on-demand source histories clean up the dependent first,
 * then restart both Collections through live-query preload. They check the
 * same live-query object and subscriber after a later source update. These
 * fixed histories sit outside the three-cut model; they do not establish
 * automatic recovery after source-only restart.
 * If adapter cleanup and local teardown both fail, the aggregate keeps the
 * adapter error primary and every local error as an ordered secondary
 * diagnostic. A lone error keeps its identity.
 * Cleanup with dependents settles as a whole. It ends every dependent and
 * always starts the Collection's own cleanup, even when a dependent's `end()`
 * throws or rejects; its promise settles only after every dependent's end and
 * the Collection's cleanup settle, by when the Collection is `cleaned-up`, and
 * it rejects with one of those failures if any failed. The failing-dependents
 * product below checks this law for every pair of dependents drawn from
 * well-behaved, throwing, rejecting, and held ends, crossed with synchronous,
 * held, and rejecting adapter cleanup and both release orders.
 * No replacement sync run is admitted until terminal publication. Concurrent
 * callers share the cleanup promise. Rejection still finalizes the old run and
 * rejects every waiter. A later ordinary preload starts a new sync run.
 * A subset load still pending at cleanup ends with one `loadingSubset:change`
 * end transition, so no subscriber keeps a load that can no longer settle.
 *
 * `expectedCleanupBoundary` is a small independent three-cut timeline model. Its
 * `dependent` field combines the live query's terminal error and the Effect's
 * disposed state because both observations mean the dependent can no longer
 * use the discarded sync run. At cleanup start, status retains the prior public
 * value while cleanup remains pending. Terminal publication opens restart
 * admission and changes status to `cleaned-up` while the cleanup Promise remains
 * pending. The Promise settles afterward. The model does not reproduce manager
 * callbacks or adapter machinery. A status listener may restart at terminal
 * publication; adjacent event-restart histories exercise that reentry.
 * Ordinary subscriptions and resumption of deferred acquisition obey the same
 * restart admission boundary. Eighteen histories cross loading/ready/error cleanup,
 * eager/on-demand sources, and admission with or without a snapshot or through
 * deferred resumption. Rejection retains no new subscriber or acquisition;
 * explicit admission after cleanup settlement starts the replacement run.
 *
 * The production driver calls the real cleanup, live-query, and Effect entry
 * points. Refinement checks run before releasing the controlled adapter gate
 * and after the cleanup promise settles. Counts, exact errors, status, rows,
 * subscription and observer ownership, and settlement are observed. The alias
 * and late-registration cases are fixed-history refinements outside the three-cut
 * model. This suite does not establish full demand/replay histories, transport
 * shutdown, persistence-wrapper behavior, or general row-publication laws.
 */
import { describe, expect, vi } from 'vitest'
import {
  BasicIndex,
  createCollection,
  createEffect,
  createLiveQueryCollection,
  eq,
} from '../src'
import { createDeferred } from '../src/deferred'
import { Query } from '../src/query/builder/index.js'
import { createPooledLiveQuery } from '../src/query/pooled-live-query.js'
import { differs, oracleProperty, pass, violation } from './oracle-config.js'
import {
  forwardAssertionJudgment,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from './oracle-assertion-adapter.js'
import {
  dependentCleanupCells,
  holds,
} from './collection-cleanup-restart-grammar-oracle.js'
import { flushPromises } from './utils'
import {
  cleanupError,
  withOracleCleanup,
} from './collection-cleanup-restart-support.js'
import type {
  DependentCleanupCell,
  DependentEnd,
} from './collection-cleanup-restart-grammar-oracle.js'
import type { CollectionDependent, SyncConfig } from '../src/types'
import type { Observation, Verdict } from './oracle-config.js'
import type { Row } from './collection-cleanup-restart-support.js'

type CleanupBoundary =
  `cleanup-start` | `terminal-publication` | `cleanup-settlement`
type CleanupBoundaryObservation<TStatus extends string> = {
  restartAdmission: `closed` | `open`
  collectionStatus: TStatus | `cleaned-up`
  cleanup: `pending` | `settled`
  dependent: `active` | `terminal`
}

/** Independent three-cut law for observations at each cleanup checkpoint. */
function expectedCleanupBoundary<TStatus extends string>(
  priorStatus: TStatus,
  boundary: CleanupBoundary,
): CleanupBoundaryObservation<TStatus> {
  if (boundary === `cleanup-start`) {
    return {
      restartAdmission: `closed`,
      collectionStatus: priorStatus,
      cleanup: `pending`,
      dependent: `terminal`,
    }
  }
  if (boundary === `terminal-publication`) {
    return {
      restartAdmission: `open`,
      collectionStatus: `cleaned-up`,
      cleanup: `pending`,
      dependent: `terminal`,
    }
  }
  return {
    restartAdmission: `open`,
    collectionStatus: `cleaned-up`,
    cleanup: `settled`,
    dependent: `terminal`,
  }
}

function observeRestartAdmission(start: () => void): `closed` | `open` {
  try {
    start()
    return `open`
  } catch (error) {
    expect(error).toMatchObject(cleanupError)
    return `closed`
  }
}

function observeCleanupSettlement(settled: boolean): `pending` | `settled` {
  return settled ? `settled` : `pending`
}

function observeDependent(active: boolean): `active` | `terminal` {
  return active ? `active` : `terminal`
}

/**
 * ## Cleanup with failing dependents
 *
 * Law: `cleanup({ dependents: true })` ends each dependent and starts the
 * Collection's own cleanup in the same call, whatever any dependent's end
 * does. Its promise settles only once every dependent's end and the
 * Collection's cleanup have settled; at that moment the Collection is
 * `cleaned-up`. It resolves when nothing failed and otherwise rejects with one
 * of the failures. Authority: the `Collection.cleanup()` JSDoc (an adapter
 * rejection rejects "after the Collection reaches its final cleaned-up
 * state"), the glossary's cleanup entry, and ARCHITECTURE law 14. The contract
 * names no precedence among failures, so the model accepts any of them.
 *
 * Model: `expectedDependentCleanup` reads only the declared cell. Work is
 * outstanding while a held dependent or a held adapter cleanup is unreleased;
 * the promise stays pending exactly that long, and the Collection keeps its
 * prior status exactly while its adapter cleanup is held.
 *
 * History grammar: an ordered pair of dependents, each ending by resolving,
 * throwing synchronously, rejecting, or holding and then resolving or
 * rejecting, or a pooled live query whose status listener throws at its end.
 * A pooled view, like a live-query Collection's emitter, gives each listener
 * its own call and reports a throw as uncaught, so that view's end succeeds
 * and the driver checks the throw was reported. Adapter cleanup is
 * synchronous, held then resolved, or held then rejected. When both sides
 * hold, either side is released first.
 *
 * Production driver: scripted dependents register through the internal
 * subscription `owner`, the same boundary every live query, Effect, and
 * pooled view uses. The driver calls the public `cleanup({ dependents: true })`
 * and releases the gates one at a time.
 *
 * Refinement check: the call returns a promise; it has ended both dependents
 * and invoked adapter cleanup by then; after each release the promise is
 * pending exactly while work is outstanding and the status matches the
 * model; the settlement continuation sees `cleaned-up` and every end settled;
 * the outcome and reason match the model.
 *
 * Calibration: ending dependents before starting the Collection's own cleanup
 * without catching a throw fails every throwing cell; settling with
 * `Promise.all` fails every cell where a dependent rejects while the adapter
 * cleanup is held; settling with `Promise.allSettled` over the dependents
 * alone fails every held-adapter cell.
 *
 * Limits: one Collection with two dependents; Effects and nested live-query
 * chains are covered only by the admission history above.
 */
// The grammar's cells, `dependentCleanupCells`, are defined in
// collection-cleanup-restart-grammar-oracle.ts, so that the ordinary grammar
// test can import them.
type Gate = `dependent-0` | `dependent-1` | `adapter`
type DependentCleanupExpectation = {
  // Gates in release order.
  releases: Array<Gate>
  // Whether the promise is still pending with these gates unreleased.
  pendingWhile: (unreleased: ReadonlySet<Gate>) => boolean
  statusWhile: (unreleased: ReadonlySet<Gate>) => `ready` | `cleaned-up`
  outcome: `resolved` | `rejected`
}

/** Independent model of one cell. */
function expectedDependentCleanup(
  cell: DependentCleanupCell,
): DependentCleanupExpectation {
  const heldDependents = cell.ends.flatMap((behavior, index) =>
    holds(behavior) ? [`dependent-${index}` as Gate] : [],
  )
  const adapter: Array<Gate> = holds(cell.adapter) ? [`adapter`] : []
  const fails = (behavior: string) =>
    behavior !== `resolve` &&
    behavior !== `sync` &&
    behavior !== `held-resolve` &&
    behavior !== `pooled-throw`
  return {
    releases: cell.adapterFirst
      ? [...adapter, ...heldDependents]
      : [...heldDependents, ...adapter],
    pendingWhile: (unreleased) => unreleased.size > 0,
    statusWhile: (unreleased) =>
      unreleased.has(`adapter`) ? `ready` : `cleaned-up`,
    outcome: [...cell.ends, cell.adapter].some(fails) ? `rejected` : `resolved`,
  }
}

const dependentCleanupReachStates = [
  `dependent-end-threw`,
  `dependent-failed-while-adapter-held`,
  `held-dependent-outlasted-adapter`,
  `adapter-rejected-after-dependent-failure`,
] as const

// The cell's driver reports each declared state it enters through `enter`;
// the property counts each cell once per state (see `states` below).
async function runDependentCleanupCell(
  cell: DependentCleanupCell,
  enter: (state: (typeof dependentCleanupReachStates)[number]) => void,
): Promise<void> {
  const expected = expectedDependentCleanup(cell)
  const gates = new Map<Gate, ReturnType<typeof createDeferred<void>>>()
  // Teardown's own cleanup must not wait on a gate nobody releases.
  let tearingDown = false
  const gate = (name: Gate) => {
    const deferred = createDeferred<void>()
    gates.set(name, deferred)
    if (tearingDown) deferred.resolve()
    return deferred.promise
  }
  const failures = new Map<Gate | `adapter-cause`, Error>()
  const failure = (name: Gate) => {
    const error = new Error(`${name} failed exactly`)
    failures.set(name, error)
    return error
  }
  let adapterCalls = 0
  let adapterSettled = false
  // A listener's throw the pooled view reports uncaught.
  const uncaught: Array<unknown> = []
  const queueMicrotask = globalThis.queueMicrotask
  globalThis.queueMicrotask = (callback) =>
    queueMicrotask(() => {
      try {
        callback()
      } catch (error) {
        if ([...failures.values()].includes(error as Error))
          uncaught.push(error)
        else throw error
      }
    })
  const source = createCollection<Row, number>({
    getKey: (row) => row.id,
    sync: {
      sync: ({ begin, write, commit, markReady }) => {
        begin()
        write({ type: `insert`, value: { id: 1, rank: 1 } })
        commit()
        markReady()
        return {
          cleanup: () => {
            adapterCalls++
            if (cell.adapter === `sync`) {
              adapterSettled = true
              return undefined
            }
            return gate(`adapter`).finally(() => {
              adapterSettled = true
              if (cell.adapter === `held-reject`) {
                failures.set(`adapter-cause`, failure(`adapter`))
                throw failures.get(`adapter`)
              }
            })
          },
        }
      },
    },
  })
  const started = [false, false]
  const settled = [false, false]
  const teardown: Array<() => void> = []
  const markFailedWhileHeld = () => {
    if (holds(cell.adapter) && !adapterSettled) {
      enter(`dependent-failed-while-adapter-held`)
    }
  }
  const register = (behavior: DependentEnd, index: 0 | 1) => {
    const name = `dependent-${index}` as Gate
    if (behavior === `pooled-throw`) {
      // A pooled view on its own field, so each is its own dependent.
      const query = new Query()
        .from({ r: source })
        .where(({ r }) => eq(index === 0 ? r.rank : r.id, 1))
      // The builder's public type hides the members the pool reads.
      const view = createPooledLiveQuery(
        query as unknown as Parameters<typeof createPooledLiveQuery>[0],
      ) as unknown as {
        on: (event: `status:change`, listener: () => void) => () => void
      }
      let thrown = false
      teardown.push(
        view.on(`status:change`, () => {
          if (thrown) return
          thrown = true
          started[index] = true
          settled[index] = true
          enter(`dependent-end-threw`)
          markFailedWhileHeld()
          throw failure(name)
        }),
      )
      return
    }
    const owner: CollectionDependent = {
      kind: `live-query`,
      active: true,
      end: () => {
        started[index] = true
        subscription.unsubscribe()
        const finish = () => {
          settled[index] = true
        }
        if (behavior === `resolve`) {
          finish()
          return Promise.resolve()
        }
        if (behavior === `throw`) {
          finish()
          enter(`dependent-end-threw`)
          throw failure(name)
        }
        if (behavior === `reject`) {
          finish()
          markFailedWhileHeld()
          return Promise.reject(failure(name))
        }
        return gate(name).then(() => {
          finish()
          if (behavior === `held-reject`) {
            markFailedWhileHeld()
            throw failure(name)
          }
        })
      },
    }
    const subscription = source.subscribeChanges(() => {}, { owner })
  }

  try {
    await source.preload()
    register(cell.ends[0], 0)
    register(cell.ends[1], 1)
    expect(source.subscribers).toHaveLength(2)

    let call: Promise<void>
    try {
      call = source.cleanup({ dependents: true })
    } catch (error) {
      throw new Error(`cleanup threw synchronously instead of rejecting`, {
        cause: error,
      })
    }
    let atSettlement:
      { status: string; ended: boolean; adapter: boolean } | undefined
    const outcome = call.then(
      () => `resolved` as const,
      (error: unknown) => ({ error }),
    )
    void outcome.then(() => {
      atSettlement = {
        status: source.status,
        ended: settled.every(Boolean),
        adapter: adapterSettled,
      }
    })
    // The call ends both dependents and starts the source's cleanup.
    expect(started, `dependents ended in the call`).toEqual([true, true])
    expect(adapterCalls, `adapter cleanup started in the call`).toBe(1)

    const unreleased = new Set(expected.releases)
    const checkpoint = async (label: string) => {
      await flushPromises()
      expect(atSettlement === undefined, `${label}: pending`).toBe(
        expected.pendingWhile(unreleased),
      )
      expect(source.status, `${label}: status`).toBe(
        expected.statusWhile(unreleased),
      )
    }
    await checkpoint(`after the call`)
    for (const name of expected.releases) {
      if (name === `adapter` && unreleased.size > 1) {
        enter(`held-dependent-outlasted-adapter`)
      }
      if (
        name === `adapter` &&
        cell.adapter === `held-reject` &&
        failures.size > 0
      ) {
        enter(`adapter-rejected-after-dependent-failure`)
      }
      gates.get(name)!.resolve()
      unreleased.delete(name)
      await checkpoint(`after releasing ${name}`)
    }

    const result = await outcome
    expect(atSettlement, `at settlement`).toEqual({
      status: `cleaned-up`,
      ended: true,
      adapter: true,
    })
    expect(result === `resolved` ? `resolved` : `rejected`).toBe(
      expected.outcome,
    )
    if (result !== `resolved`) {
      const reason = result.error as { cause?: unknown }
      const dependentFailures = [
        failures.get(`dependent-0`),
        failures.get(`dependent-1`),
      ].filter(Boolean)
      expect(
        dependentFailures.includes(reason as Error) ||
          (failures.has(`adapter-cause`) &&
            reason.cause === failures.get(`adapter-cause`)),
        `rejects with one of this cell's failures`,
      ).toBe(true)
    }
    expect(source.status).toBe(`cleaned-up`)
    await flushPromises()
    cell.ends.forEach((behavior, index) => {
      if (behavior === `pooled-throw`)
        expect(
          uncaught,
          `dependent-${index}'s listener throw is reported uncaught`,
        ).toContain(failures.get(`dependent-${index}` as Gate))
    })
  } finally {
    globalThis.queueMicrotask = queueMicrotask
    tearingDown = true
    for (const deferred of gates.values()) deferred.resolve()
    for (const stop of teardown) stop()
    await flushPromises()
    await source.cleanup({ dependents: true }).catch(() => undefined)
  }
}

async function runSubscriberAdmissionCase({
  priorStatus,
  syncMode,
  admission,
}: {
  priorStatus: `loading` | `ready` | `error`
  syncMode: `eager` | `on-demand`
  admission: `subscribe` | `snapshot` | `resume`
}): Promise<void> {
  const cleanupGate = createDeferred<void>()
  let starts = 0
  let acquisitions = 0
  let callbackCount = 0
  const subscriberCounts: Array<number> = []
  const rows = new Map<number, Row>()
  let publish = () => {}
  const collection = createCollection<Row, number>({
    getKey: (row) => row.id,
    syncMode,
    sync: {
      sync: ({ begin, write, commit, markReady, fail }) => {
        starts++
        publish = () => {
          begin()
          write({ type: `insert`, value: { id: 1, rank: starts } })
          commit()
        }
        if (priorStatus === `ready` || starts > 1) markReady()
        if (priorStatus === `error` && starts === 1) {
          fail(new Error(`initial source error`))
        }
        return {
          cleanup: () => cleanupGate.promise,
          loadSubset: () => {
            acquisitions++
            return true
          },
        }
      },
    },
  })
  let subscription: ReturnType<typeof collection.subscribeChanges> | undefined
  const subscribe = () => {
    subscription = collection.subscribeChanges(
      (changes) => {
        callbackCount++
        for (const change of changes) {
          if (change.type === `delete`) rows.delete(change.key)
          else {
            const { id, rank } = change.value
            rows.set(change.key, { id, rank })
          }
        }
      },
      {
        includeInitialState: admission !== `subscribe`,
        deferAcquisition: admission === `resume`,
      },
    )
  }
  const admit = () => {
    if (admission === `resume`) subscription!.resumeDeferredAcquisition()
    else subscribe()
  }
  const off = collection.on(`subscribers:change`, ({ subscriberCount }) => {
    subscriberCounts.push(subscriberCount)
  })

  await withOracleCleanup(async () => {
    collection.startSyncImmediate()
    const cleanup = collection.cleanup()
    // A deferring subscription starts no source work and may keep its
    // logical demand. Only its attempted resumption must be rejected.
    if (admission === `resume`) subscribe()
    // Deferred admission may report its local snapshot. The rejected
    // resumption must add no callback to that already-observed prefix.
    const callbacksBeforeAdmission = callbackCount
    const atStart = expectedCleanupBoundary(priorStatus, `cleanup-start`)
    expect(collection.status).toBe(atStart.collectionStatus)
    expect(observeRestartAdmission(admit)).toBe(atStart.restartAdmission)
    expect(collection.subscriberCount).toBe(0)
    expect(subscriberCounts).toEqual([])
    expect(callbackCount).toBe(callbacksBeforeAdmission)
    expect(acquisitions).toBe(0)
    expect(starts).toBe(1)
    if (admission === `resume`) {
      expect(subscription!.isDeferringAcquisition()).toBe(true)
    }

    cleanupGate.resolve()
    await cleanup
    const settled = expectedCleanupBoundary(priorStatus, `cleanup-settlement`)
    expect(collection.status).toBe(settled.collectionStatus)
    expect(starts).toBe(1)
    expect(collection.subscriberCount).toBe(0)
    expect(callbackCount).toBe(callbacksBeforeAdmission)
    expect(observeRestartAdmission(admit)).toBe(settled.restartAdmission)
    expect(collection.subscriberCount).toBe(1)
    expect(starts).toBe(2)
    publish()
    expect([...rows.values()]).toEqual([{ id: 1, rank: 2 }])
  }, [
    () => cleanupGate.resolve(),
    () => subscription?.unsubscribe(),
    off,
    () => collection.cleanup(),
  ])
}

async function runRestartBoundaryHistory(): Promise<void> {
  const cleanupGate = createDeferred<void>()
  let starts = 0
  let cleanups = 0
  let sourceCleanupSettled = false
  const statuses: Array<string> = []
  const settlementOrder: Array<string> = []
  let publicCleanupSettled = false
  let atTerminalPublication:
    | Pick<CleanupBoundaryObservation<`ready`>, `collectionStatus` | `cleanup`>
    | undefined
  const collection = createCollection<Row, number>({
    getKey: (row) => row.id,
    sync: {
      sync: ({ markReady }) => {
        starts++
        markReady()
        return {
          cleanup: () => {
            cleanups++
            return cleanupGate.promise.then(() => {
              sourceCleanupSettled = true
              settlementOrder.push(`adapter-cleanup-settled`)
            })
          },
        }
      },
    },
  })
  const off = collection.on(`status:change`, ({ status }) => {
    statuses.push(status)
    if (status === `cleaned-up`) {
      atTerminalPublication = {
        collectionStatus: status,
        cleanup: observeCleanupSettlement(publicCleanupSettled),
      }
      settlementOrder.push(`cleaned-up-event`)
    }
  })

  try {
    await collection.preload()
    statuses.length = 0

    const firstCleanup = collection.cleanup()
    const concurrentCleanup = collection.cleanup()
    void firstCleanup.then(() => {
      publicCleanupSettled = true
      settlementOrder.push(`public-cleanup-promise-continuation`)
    })

    const atCleanupStart = expectedCleanupBoundary(`ready`, `cleanup-start`)
    expect(sourceCleanupSettled).toBe(false)
    expect(collection.status).toBe(atCleanupStart.collectionStatus)
    expect(statuses).toEqual([])
    expect(cleanups).toBe(1)
    expect(concurrentCleanup).toBe(firstCleanup)
    expect(observeRestartAdmission(() => collection.startSyncImmediate())).toBe(
      atCleanupStart.restartAdmission,
    )

    cleanupGate.resolve()
    await Promise.all([firstCleanup, concurrentCleanup])

    const atCleanupSettlement = expectedCleanupBoundary(
      `ready`,
      `cleanup-settlement`,
    )
    expect(sourceCleanupSettled).toBe(true)
    const terminalPublication = expectedCleanupBoundary(
      `ready`,
      `terminal-publication`,
    )
    expect(atTerminalPublication).toEqual({
      collectionStatus: terminalPublication.collectionStatus,
      cleanup: terminalPublication.cleanup,
    })
    expect(collection.status).toBe(atCleanupSettlement.collectionStatus)
    expect(statuses).toEqual([`cleaned-up`])
    expect(settlementOrder).toEqual([
      `adapter-cleanup-settled`,
      `cleaned-up-event`,
      `public-cleanup-promise-continuation`,
    ])

    await expect(collection.cleanup()).resolves.toBeUndefined()
    expect(cleanups).toBe(1)

    expect(observeRestartAdmission(() => collection.startSyncImmediate())).toBe(
      atCleanupSettlement.restartAdmission,
    )
    expect(starts).toBe(2)
    expect(collection.status).toBe(`ready`)
  } finally {
    cleanupGate.resolve()
    off()
    await collection.cleanup()
  }
}

async function runLoadingCleanupHistory(): Promise<void> {
  const cleanupGate = createDeferred<void>()
  const statuses: Array<string> = []
  let starts = 0
  const collection = createCollection<Row, number>({
    getKey: (row) => row.id,
    sync: {
      sync: ({ markReady }) => {
        starts++
        if (starts > 1) markReady()
        return { cleanup: () => cleanupGate.promise }
      },
    },
  })
  const off = collection.on(`status:change`, ({ status }) => {
    statuses.push(status)
  })

  try {
    collection.startSyncImmediate()
    expect(collection.status).toBe(`loading`)
    statuses.length = 0

    let cleanupSettled = false
    const cleanup = collection.cleanup().then(() => {
      cleanupSettled = true
    })
    const atCleanupStart = expectedCleanupBoundary(`loading`, `cleanup-start`)

    // A rule that forces ready at cleanup start fails at this held cut.
    expect(collection.status).toBe(atCleanupStart.collectionStatus)
    expect(statuses).toEqual([])
    expect(observeCleanupSettlement(cleanupSettled)).toBe(
      atCleanupStart.cleanup,
    )
    expect(observeRestartAdmission(() => collection.startSyncImmediate())).toBe(
      atCleanupStart.restartAdmission,
    )

    cleanupGate.resolve()
    await cleanup
    const atCleanupSettlement = expectedCleanupBoundary(
      `loading`,
      `cleanup-settlement`,
    )
    expect(collection.status).toBe(atCleanupSettlement.collectionStatus)
    expect(statuses).toEqual([`cleaned-up`])
    expect(observeCleanupSettlement(cleanupSettled)).toBe(
      atCleanupSettlement.cleanup,
    )

    collection.startSyncImmediate()
    expect(starts).toBe(2)
    expect(collection.status).toBe(`ready`)
  } finally {
    cleanupGate.resolve()
    off()
    await collection.cleanup()
  }
}

async function runDependentPreloadHistory(): Promise<void> {
  const cleanupGate = createDeferred<void>()
  const loadGate = createDeferred<void>()
  const loadEntered = createDeferred<void>()
  const source = createCollection<Row, number>({
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    sync: {
      sync: ({ markReady }) => {
        markReady()
        return {
          loadSubset: () => {
            loadEntered.resolve()
            return loadGate.promise
          },
          cleanup: () => cleanupGate.promise,
        }
      },
    },
  })
  const live = createLiveQueryCollection((q) => q.from({ row: source }))
  const message =
    `Source collection '${source.id}' was manually cleaned up while live query '${live.id}' depends on it. ` +
    `Live queries prevent automatic GC, so this was likely a manual cleanup() call.`
  const reports = vi.spyOn(console, `error`).mockImplementation(() => {})
  const preload = live.preload().then(
    () => ({ status: `fulfilled` as const }),
    (error: unknown) => ({ status: `rejected` as const, error }),
  )

  try {
    await loadEntered.promise
    // Internal teardown that bypasses cleanup admission, such as a retiring
    // facade, still crashes the dependent at cleanup start.
    let cleanupSettled = false
    const cleanup = source._lifecycle.cleanup().then(() => {
      cleanupSettled = true
    })

    const atCleanupStart = expectedCleanupBoundary(`ready`, `cleanup-start`)
    expect(source.status).toBe(atCleanupStart.collectionStatus)
    expect(observeCleanupSettlement(cleanupSettled)).toBe(
      atCleanupStart.cleanup,
    )
    expect(observeDependent(live.status !== `crashed`)).toBe(
      atCleanupStart.dependent,
    )
    expect(await preload).toMatchObject({
      status: `rejected`,
      error: { message },
    })

    cleanupGate.resolve()
    await cleanup
    expect(source.status).toBe(`cleaned-up`)
    expect(reports.mock.calls).toEqual([[`[Live Query Error] ${message}`]])
  } finally {
    cleanupGate.resolve()
    loadGate.resolve()
    reports.mockRestore()
    await live.cleanup()
    await source.cleanup()
  }
}

async function runDependentEffectHistory(): Promise<void> {
  const cleanupGate = createDeferred<void>()
  const handlerGate = createDeferred<void>()
  const handlerEntered = createDeferred<void>()
  const sourceErrors: Array<Error> = []
  let adapterCleanupStarted = 0
  const source = createCollection<Row, number>({
    getKey: (row) => row.id,
    sync: {
      sync: ({ begin, write, commit, markReady }) => {
        begin()
        write({ type: `insert`, value: { id: 1, rank: 1 } })
        commit()
        markReady()
        return {
          cleanup: () => {
            adapterCleanupStarted++
            return cleanupGate.promise
          },
        }
      },
    },
  })
  const effect = createEffect({
    query: (q) => q.from({ row: source }),
    onEnter: () => {
      handlerEntered.resolve()
      return handlerGate.promise
    },
    onSourceError: (error) => sourceErrors.push(error),
  })

  try {
    await handlerEntered.promise
    expect(effect.disposed).toBe(false)
    expect(source.subscriberCount).toBe(1)

    // The public cleanup refuses while the Effect reads the source.
    // Internal teardown that bypasses it disposes the Effect at cleanup
    // start.
    await expect(source.cleanup()).rejects.toThrow(/dependent/)
    let cleanupSettled = false
    const cleanup = source._lifecycle.cleanup().then(() => {
      cleanupSettled = true
    })
    const atCleanupStart = expectedCleanupBoundary(`ready`, `cleanup-start`)

    expect(adapterCleanupStarted).toBe(1)
    expect(source.status).toBe(atCleanupStart.collectionStatus)
    expect(observeCleanupSettlement(cleanupSettled)).toBe(
      atCleanupStart.cleanup,
    )
    expect(observeDependent(!effect.disposed)).toBe(atCleanupStart.dependent)
    expect(source.subscriberCount).toBe(0)
    expect(sourceErrors).toEqual([
      expect.objectContaining({
        message: `Source collection '${source.id}' was cleaned up while effect depends on it`,
      }),
    ])
    let effectDisposalSettled = false
    const effectDisposal = effect.dispose().then(() => {
      effectDisposalSettled = true
    })
    expect(effectDisposalSettled).toBe(false)

    handlerGate.resolve()
    await effectDisposal
    expect(effectDisposalSettled).toBe(true)
    expect(cleanupSettled).toBe(false)

    cleanupGate.resolve()
    await cleanup
    const atCleanupSettlement = expectedCleanupBoundary(
      `ready`,
      `cleanup-settlement`,
    )

    expect(observeCleanupSettlement(cleanupSettled)).toBe(
      atCleanupSettlement.cleanup,
    )
    expect(source.status).toBe(atCleanupSettlement.collectionStatus)
    expect(observeDependent(!effect.disposed)).toBe(
      atCleanupSettlement.dependent,
    )
    expect(sourceErrors).toHaveLength(1)
  } finally {
    cleanupGate.resolve()
    handlerGate.resolve()
    await effect.dispose()
    await source.cleanup()
  }
}

async function runLateEffectCase({
  priorStatus,
  syncMode,
  cleaningPosition,
}: {
  priorStatus: `loading` | `ready` | `error`
  syncMode: `eager` | `on-demand`
  cleaningPosition: `first` | `second`
}): Promise<void> {
  const cleanupGate = createDeferred<void>()
  let starts = 0
  const source = createCollection<Row, number>({
    getKey: (row) => row.id,
    syncMode,
    sync: {
      sync: ({ markReady, fail }) => {
        starts++
        if (priorStatus === `ready` || starts > 1) markReady()
        if (priorStatus === `error` && starts === 1) {
          fail(new Error(`initial source error`))
        }
        return {
          cleanup: () => cleanupGate.promise,
          loadSubset: () => true,
        }
      },
    },
  })
  const healthySource = createCollection<Row, number>({
    getKey: (row) => row.id,
    sync: { sync: ({ markReady }) => markReady() },
  })
  source.createIndex((row) => row.id, { indexType: BasicIndex })
  healthySource.createIndex((row) => row.id, { indexType: BasicIndex })
  const registerCleanupStart = source._onCleanupStart.bind(source)
  let activeCleanupStartObservers = 0
  source._onCleanupStart = (callback) => {
    activeCleanupStartObservers++
    const unsubscribe = registerCleanupStart(callback)
    let active = true
    return () => {
      if (!active) return
      active = false
      activeCleanupStartObservers--
      unsubscribe()
    }
  }

  const firstSource = cleaningPosition === `first` ? source : healthySource
  const secondSource = cleaningPosition === `second` ? source : healthySource
  const errors: Array<string> = []
  let batches = 0
  const create = () =>
    createEffect({
      query: (q) =>
        q
          .from({ first: firstSource })
          .join(
            { second: secondSource },
            ({ first, second }) => eq(first.id, second.id),
            `inner`,
          ),
      onBatch: () => {
        batches++
      },
      onSourceError: (error) => {
        errors.push(error.message)
      },
    })
  let effect: ReturnType<typeof createEffect> | undefined
  await withOracleCleanup(async () => {
    source.startSyncImmediate()
    const cleanup = source.cleanup()
    effect = create()
    const atStart = expectedCleanupBoundary(priorStatus, `cleanup-start`)
    expect(observeDependent(!effect.disposed)).toBe(atStart.dependent)
    expect(source.status).toBe(atStart.collectionStatus)
    expect(source.subscriberCount).toBe(0)
    expect(healthySource.subscriberCount).toBe(0)
    expect(activeCleanupStartObservers).toBe(0)
    expect(batches).toBe(0)
    expect(errors).toEqual([
      `Source collection '${source.id}' was cleaned up while effect depends on it`,
    ])

    cleanupGate.resolve()
    await cleanup
    expect(effect.disposed).toBe(true)
    expect(source.subscriberCount).toBe(0)
    expect(healthySource.subscriberCount).toBe(0)
    // A later, explicit Effect construction is allowed. The retired Effect
    // stays disposed; neither cleanup settlement nor restart revives it.
    effect = create()
    expect(effect.disposed).toBe(false)
    expect(source.subscriberCount).toBe(1)
    expect(healthySource.subscriberCount).toBe(1)
    expect(activeCleanupStartObservers).toBeGreaterThan(0)
    expect(errors).toHaveLength(1)
  }, [
    () => cleanupGate.resolve(),
    () => effect?.dispose(),
    () => source.cleanup(),
    () => healthySource.cleanup(),
  ])
  expect(activeCleanupStartObservers).toBe(0)
}

describe(`Collection cleanup with failing dependents oracle`, () => {
  oracleProperty({
    id: `collection-cleanup.dependents`,
    law: {
      statement: `\`cleanup({ dependents: true })\` ends each dependent and starts the Collection's own cleanup in the same call; its promise settles only once every end and the Collection's cleanup have settled, when the Collection is \`cleaned-up\`, and rejects with one of the failures if any failed.`,
      authority: `The \`Collection.cleanup()\` JSDoc, the glossary's cleanup entry, and ARCHITECTURE law 14, as stated above`,
      limits: `One Collection with two dependents; Effects and nested live-query chains are covered only by the admission histories.`,
    },
    // What this oracle owns: the gap report judges public Collection cleanup and
    // the lifecycle manager behind it, the terminal error of a pooled live query
    // that depends on a cleaning Collection, and the disposal of an Effect at
    // cleanup start.
    owns: [
      `src/collection/index.ts#CollectionImpl.cleanup`,
      `src/collection/lifecycle.ts`,
      `src/query/pooled-live-query.ts`,
      `src/query/effect.ts#createEffect`,
    ],
    histories: {
      enumerated: dependentCleanupCells,
      // The fixed product retains its original one-history minimum for each
      // state, with each cell counted only once however often it enters one.
      states: dependentCleanupReachStates,
    },
    label: ({ id }) =>
      `settles after every dependent and the source's own cleanup: ${id}`,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `collection-cleanup.dependents`,
        plan,
        observe,
        () =>
          runDependentCleanupCell(plan.history, (state) =>
            observe(`reach`, state),
          ),
      ),
    check: forwardAssertionJudgment,
  })
})

describe(`Collection cleanup admission oracle`, () => {
  // These paths share the three-cut model above. The held adapter promise
  // reaches cleanup start without confusing the retained public status with
  // permission to start another sync run. No automatic retry is requested.
  const subscriberAdmissionCases = (
    [`loading`, `ready`, `error`] as const
  ).flatMap((priorStatus) =>
    ([`eager`, `on-demand`] as const).flatMap((syncMode) =>
      ([`subscribe`, `snapshot`, `resume`] as const).map((admission) => ({
        priorStatus,
        syncMode,
        admission,
      })),
    ),
  )

  oracleProperty({
    id: `collection-cleanup.subscriber-admission`,
    law: {
      statement: `Cleanup start closes subscriber admission, deferred resumption, and acquisition while the prior status is retained; after cleanup settlement an explicit admission starts the replacement sync run, as the three-cut model predicts.`,
      authority: `The public \`Collection.cleanup()\` contract and the glossary's cleanup and cleanup-start terms, as stated above`,
      limits: `Eighteen histories crossing loading, ready, and error cleanup, eager and on-demand sources, and subscribe, snapshot, and resume admission.`,
    },
    // What this oracle owns: the gap report judges public Collection cleanup and
    // the lifecycle manager behind it, the terminal error of a pooled live query
    // that depends on a cleaning Collection, and the disposal of an Effect at
    // cleanup start.
    owns: [
      `src/collection/index.ts#CollectionImpl.cleanup`,
      `src/collection/lifecycle.ts`,
      `src/query/pooled-live-query.ts`,
      `src/query/effect.ts#createEffect`,
    ],
    histories: subscriberAdmissionCases,
    label: ({ admission, priorStatus, syncMode }) =>
      `closes ${admission} admission during ${priorStatus} ${syncMode} cleanup`,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `collection-cleanup.subscriber-admission`,
        plan,
        observe,
        () => runSubscriberAdmissionCase(plan.history),
      ),
    check: forwardAssertionJudgment,
  })

  const restartBoundaryHistorys = [
    { name: `waits for source cleanup before publishing the restart boundary` },
  ]
  oracleProperty({
    id: `collection-cleanup.restart-boundary`,
    law: {
      statement: `Restart admission stays closed until adapter cleanup settles, \`cleaned-up\` is published at terminal publication, and the cleanup promise settles afterward, as the three-cut model predicts.`,
      authority: `The public \`Collection.cleanup()\` contract and the glossary's cleanup and cleanup-start terms, as stated above`,
      limits: `One fixed history outside the generated grammar.`,
    },
    // What this oracle owns: the gap report judges public Collection cleanup and
    // the lifecycle manager behind it, the terminal error of a pooled live query
    // that depends on a cleaning Collection, and the disposal of an Effect at
    // cleanup start.
    owns: [
      `src/collection/index.ts#CollectionImpl.cleanup`,
      `src/collection/lifecycle.ts`,
      `src/query/pooled-live-query.ts`,
      `src/query/effect.ts#createEffect`,
    ],
    histories: restartBoundaryHistorys,
    label: ({ name }) => name,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `collection-cleanup.restart-boundary`,
        plan,
        observe,
        () => runRestartBoundaryHistory(),
      ),
    check: forwardAssertionJudgment,
  })

  const loadingCleanupHistorys = [
    { name: `retains loading status at cleanup start, then admits restart` },
  ]
  oracleProperty({
    id: `collection-cleanup.loading-restart`,
    law: {
      statement: `A loading Collection keeps its loading status at cleanup start and admits a restart only after cleanup settles, as the three-cut model predicts.`,
      authority: `The public \`Collection.cleanup()\` contract and the glossary's cleanup and cleanup-start terms, as stated above`,
      limits: `One fixed history outside the generated grammar.`,
    },
    // What this oracle owns: the gap report judges public Collection cleanup and
    // the lifecycle manager behind it, the terminal error of a pooled live query
    // that depends on a cleaning Collection, and the disposal of an Effect at
    // cleanup start.
    owns: [
      `src/collection/index.ts#CollectionImpl.cleanup`,
      `src/collection/lifecycle.ts`,
      `src/query/pooled-live-query.ts`,
      `src/query/effect.ts#createEffect`,
    ],
    histories: loadingCleanupHistorys,
    label: ({ name }) => name,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `collection-cleanup.loading-restart`,
        plan,
        observe,
        () => runLoadingCleanupHistory(),
      ),
    check: forwardAssertionJudgment,
  })

  const dependentPreloadHistorys = [
    {
      name: `rejects dependent preload when cleanup starts before terminal settlement`,
    },
  ]
  oracleProperty({
    id: `collection-cleanup.dependent-preload`,
    law: {
      statement: `A dependent live query enters terminal error at cleanup start, before terminal settlement, as the three-cut model predicts.`,
      authority: `The public \`Collection.cleanup()\` contract and the glossary's cleanup and cleanup-start terms, as stated above`,
      limits: `One fixed history outside the generated grammar.`,
    },
    // What this oracle owns: the gap report judges public Collection cleanup and
    // the lifecycle manager behind it, the terminal error of a pooled live query
    // that depends on a cleaning Collection, and the disposal of an Effect at
    // cleanup start.
    owns: [
      `src/collection/index.ts#CollectionImpl.cleanup`,
      `src/collection/lifecycle.ts`,
      `src/query/pooled-live-query.ts`,
      `src/query/effect.ts#createEffect`,
    ],
    histories: dependentPreloadHistorys,
    label: ({ name }) => name,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `collection-cleanup.dependent-preload`,
        plan,
        observe,
        () => runDependentPreloadHistory(),
      ),
    check: forwardAssertionJudgment,
  })

  const dependentEffectHistorys = [
    {
      name: `disposes a dependent Effect when cleanup starts before terminal settlement`,
    },
  ]
  oracleProperty({
    id: `collection-cleanup.dependent-effect`,
    law: {
      statement: `A dependent Effect is disposed at cleanup start, before terminal settlement, as the three-cut model predicts.`,
      authority: `The public \`Collection.cleanup()\` contract and the glossary's cleanup and cleanup-start terms, as stated above`,
      limits: `One fixed history outside the generated grammar.`,
    },
    // What this oracle owns: the gap report judges public Collection cleanup and
    // the lifecycle manager behind it, the terminal error of a pooled live query
    // that depends on a cleaning Collection, and the disposal of an Effect at
    // cleanup start.
    owns: [
      `src/collection/index.ts#CollectionImpl.cleanup`,
      `src/collection/lifecycle.ts`,
      `src/query/pooled-live-query.ts`,
      `src/query/effect.ts#createEffect`,
    ],
    histories: dependentEffectHistorys,
    label: ({ name }) => name,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `collection-cleanup.dependent-effect`,
        plan,
        observe,
        () => runDependentEffectHistory(),
      ),
    check: forwardAssertionJudgment,
  })

  const lateEffectCases = ([`loading`, `ready`, `error`] as const).flatMap(
    (priorStatus) =>
      ([`eager`, `on-demand`] as const).flatMap((syncMode) =>
        ([`first`, `second`] as const).map((cleaningPosition) => ({
          priorStatus,
          syncMode,
          cleaningPosition,
        })),
      ),
  )

  // Effects must retire at cleanup start, including when construction reaches
  // a source whose adapter cleanup is already pending. The same boundary model
  // requires a terminal dependent without partial subscription ownership.
  oracleProperty({
    id: `collection-cleanup.late-effect`,
    law: {
      statement: `An Effect constructed against a Collection whose cleanup has started is a terminal dependent with no partial subscription ownership; a later explicit construction after cleanup settlement is admitted.`,
      authority: `The public \`Collection.cleanup()\` contract and the glossary's cleanup and cleanup-start terms, as stated above`,
      limits: `Twelve histories crossing loading, ready, and error cleanup, eager and on-demand sources, and the cleaning source's join position.`,
    },
    // What this oracle owns: the gap report judges public Collection cleanup and
    // the lifecycle manager behind it, the terminal error of a pooled live query
    // that depends on a cleaning Collection, and the disposal of an Effect at
    // cleanup start.
    owns: [
      `src/collection/index.ts#CollectionImpl.cleanup`,
      `src/collection/lifecycle.ts`,
      `src/query/pooled-live-query.ts`,
      `src/query/effect.ts#createEffect`,
    ],
    histories: lateEffectCases,
    label: ({ priorStatus, syncMode, cleaningPosition }) =>
      `releases a late Effect during ${priorStatus} ${syncMode} cleanup of its ${cleaningPosition} source`,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `collection-cleanup.late-effect`,
        plan,
        observe,
        () => runLateEffectCase(plan.history),
      ),
    check: forwardAssertionJudgment,
  })
})

/**
 * ## Which consumer survives source cleanup and restart?
 *
 * Law 14 lets a direct subscription survive public cleanup, and law 15 says
 * that a subscriber that survives cleanup still asks for data in the next
 * sync run. The raw publication decision in
 * `docs/contributing/oracle-reviews/2026-10-30-raw-collection-publication-decision.md`
 * gives that subscriber each applied source transaction, also while its new
 * acquisition is pending, and a later load failure does not retract it. So a
 * source write after restart reaches the direct subscriber at once, and the
 * restart acquisition's settlement, resolved or rejected, publishes nothing
 * more.
 *
 * A live query is different. Public cleanup refuses while it reads the
 * source, and internal teardown that bypasses the refusal crashes it at
 * cleanup start (law 14). Law 16 makes `crashed` final in place: nothing but
 * the query's own cleanup leaves it. A source restart, a later source write,
 * and the restart acquisition's settlement therefore leave the query crashed,
 * showing the rows it showed when it crashed and publishing nothing. Its
 * source subscription is not cleaned up, so it too asks again in the next
 * sync run (law 15), as the earlier fixed history of this case recorded.
 *
 * Histories: the consumer, direct or live, crossed with the restart
 * acquisition's settlement, resolve or reject. An on-demand source answers
 * the first acquisition synchronously with one row and holds the next. The
 * driver observes five cuts: after the first acquisition, after cleanup,
 * after restart, after a source write while the restart acquisition is
 * pending, and after that acquisition settles. At each it records the
 * consumer's public read (`toArray` for the live query, the callback's rows
 * for the direct subscription), the callback's rows, the publications since
 * the previous cut, the acquisition count, and the live query's status.
 * Cleanup may republish the same rows with new row metadata, so the restart
 * cut owes only that every such publication shows the initial rows. The model
 * reads only the history. Limits: one key, one write after restart, a
 * synchronous first acquisition, and no truncate or reload during the
 * restart acquisition.
 */
type ConsumerRestartHistory = {
  consumer: `direct` | `live`
  outcome: `resolve` | `reject`
}
type ConsumerRow = { id: string; version: number }
type ConsumerRestartCut = {
  acquisitions?: number
  publicCleanup?: string
  source?: ReadonlyArray<ConsumerRow>
  read?: ReadonlyArray<ConsumerRow>
  events?: ReadonlyArray<ConsumerRow>
  publications?: ReadonlyArray<ReadonlyArray<ConsumerRow>>
  status?: string
}

const restartInitialRows: ReadonlyArray<ConsumerRow> = [
  { id: `row`, version: 1 },
]
const restartReplacementRows: ReadonlyArray<ConsumerRow> = [
  { id: `row`, version: 2 },
]
const consumerRestartCuts = [
  `first acquisition`,
  `cleanup`,
  `restart`,
  `source write`,
  `restart settlement`,
] as const

/** Independent model: the owed value of every observed field at each cut. */
function expectedConsumerRestart({
  consumer,
}: ConsumerRestartHistory): Record<
  (typeof consumerRestartCuts)[number],
  ConsumerRestartCut
> {
  const live = consumer === `live`
  // The crashed query keeps the rows it showed; the direct subscriber shows
  // each applied transaction.
  const shown = live ? restartInitialRows : restartReplacementRows
  const crashed = live ? { status: `crashed` } : {}
  return {
    [`first acquisition`]: {
      acquisitions: 1,
      read: restartInitialRows,
      events: restartInitialRows,
    },
    cleanup: {
      publicCleanup: live ? `rejected: dependent` : `resolved`,
      ...crashed,
    },
    // `publications` here is the set the check allows: each shows these rows.
    restart: {
      acquisitions: 2,
      read: restartInitialRows,
      events: restartInitialRows,
      publications: [restartInitialRows],
      ...crashed,
    },
    [`source write`]: {
      source: restartReplacementRows,
      read: shown,
      events: shown,
      publications: live ? [] : [restartReplacementRows],
      ...crashed,
    },
    [`restart settlement`]: {
      read: shown,
      events: shown,
      publications: [],
      ...crashed,
    },
  }
}

function consumerRows(values: ReadonlyArray<ConsumerRow>): Array<ConsumerRow> {
  return values.map(({ id, version }) => ({ id, version }))
}

async function runConsumerRestartHistory(
  { consumer, outcome }: ConsumerRestartHistory,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  let operations!: Parameters<SyncConfig<ConsumerRow, string>[`sync`]>[0]
  let acquisitions = 0
  const pending = createDeferred<void>()
  void pending.promise.catch(() => undefined)
  const source = createCollection<ConsumerRow, string>({
    getKey: ({ id }) => id,
    syncMode: `on-demand`,
    sync: {
      sync: (next) => {
        operations = next
        next.markReady()
        return {
          loadSubset: () => {
            if (++acquisitions > 1) return pending.promise
            next.begin()
            for (const row of restartInitialRows)
              next.write({ type: `insert`, value: row })
            next.commit()
            return true
          },
          unloadSubset: () => {},
        }
      },
    },
  })
  const live =
    consumer === `live`
      ? createLiveQueryCollection((q) => q.from({ row: source }))
      : undefined
  const visible = new Map<string, ConsumerRow>()
  const readEvents = () => consumerRows([...visible.values()])
  const read = () => (live ? consumerRows(live.toArray) : readEvents())
  let publications: Array<Array<ConsumerRow>> = []
  const subscription = (live ?? source).subscribeChanges(
    (changes) => {
      for (const change of changes) {
        if (change.type === `delete`) visible.delete(String(change.key))
        else visible.set(String(change.key), { ...change.value })
      }
      publications.push(readEvents())
    },
    { includeInitialState: consumer === `live` },
  )
  // The crash reports a live-query error; it is part of the history.
  const reports = vi.spyOn(console, `error`).mockImplementation(() => {})
  const cut = (checkpoint: string, fields: ConsumerRestartCut) => {
    observe(checkpoint, {
      ...fields,
      ...(live ? { status: live.status } : {}),
    })
    publications = []
  }
  await withOracleCleanup(async () => {
    if (live) await live.preload()
    else subscription.requestSnapshot({})
    await flushPromises()
    observe(`first acquisition`, {
      acquisitions,
      read: read(),
      events: readEvents(),
    })
    publications = []

    let publicCleanup: string
    try {
      await source.cleanup()
      publicCleanup = `resolved`
    } catch (error) {
      publicCleanup =
        error instanceof Error && /dependent/.test(error.message)
          ? `rejected: dependent`
          : `rejected: ${String(error)}`
    }
    // Internal teardown bypasses the refusal, as a retiring facade does.
    if (live) await source._lifecycle.cleanup()
    cut(`cleanup`, { publicCleanup })
    if (live?.status === `crashed`) observe(`reach`, `crashed-before-restart`)

    source.startSyncImmediate()
    await flushPromises()
    cut(`restart`, {
      acquisitions,
      read: read(),
      events: readEvents(),
      publications,
    })

    operations.begin()
    for (const row of restartReplacementRows)
      operations.write({ type: `insert`, value: row })
    await operations.commit()
    await flushPromises()
    observe(`reach`, `write-during-restart-acquisition`)
    cut(`source write`, {
      source: consumerRows(source.toArray),
      read: read(),
      events: readEvents(),
      publications,
    })

    if (outcome === `resolve`) pending.resolve()
    else pending.reject(new Error(`restart failed`))
    await flushPromises()
    observe(`reach`, `restart-acquisition-${outcome}`)
    cut(`restart settlement`, {
      read: read(),
      events: readEvents(),
      publications,
    })
  }, [
    () => pending.resolve(),
    () => subscription.unsubscribe(),
    () => live?.cleanup(),
    () => source.cleanup(),
    () => reports.mockRestore(),
  ])
}

/**
 * The refinement check. Every cut compares exactly with the model, except the
 * restart cut's publications, which may be any number of republications of
 * the rows the model names.
 */
function checkConsumerRestart(law: string) {
  return (
    _history: ConsumerRestartHistory,
    trace: ReadonlyArray<Observation>,
    expected: ReturnType<typeof expectedConsumerRestart>,
  ): Verdict => {
    for (const checkpoint of consumerRestartCuts) {
      const observed = trace.find(
        (observation) => observation.checkpoint === checkpoint,
      )
      if (!observed)
        return violation(checkpoint, `the driver did not reach this cut`, law)
      const owed = expected[checkpoint]
      const actual = observed.value as ConsumerRestartCut
      if (checkpoint === `restart`) {
        const allowed = owed.publications![0]!
        const { publications = [], ...rest } = actual
        const { publications: _allowed, ...owedRest } = owed
        const verdict =
          differs(checkpoint, law, rest, owedRest) ??
          differs(
            checkpoint,
            law,
            publications.filter(
              (rows) => JSON.stringify(rows) !== JSON.stringify(allowed),
            ),
            [],
            `a publication during cleanup and restart changed the rows`,
          )
        if (verdict) return verdict
        continue
      }
      const verdict = differs(checkpoint, law, actual, owed)
      if (verdict) return verdict
    }
    return pass
  }
}

describe(`Collection cleanup and restart of a source's consumers`, () => {
  const outcomes = [`resolve`, `reject`] as const
  const label = ({ consumer, outcome }: ConsumerRestartHistory) =>
    `${consumer} consumer through source cleanup, restart, and a ${outcome}d restart acquisition`
  const directHistories: Array<ConsumerRestartHistory> = outcomes.map(
    (outcome) => ({ consumer: `direct`, outcome }),
  )
  const liveHistories: Array<ConsumerRestartHistory> = outcomes.map(
    (outcome) => ({ consumer: `live`, outcome }),
  )
  const directLaw = `surviving direct subscription`
  const crashedLaw = `crashed dependent stays crashed`
  // Replace the source-write cut with the old retention design: the direct
  // subscriber would show its rows from before the write until the restart
  // acquisition settled.
  const heldWrite = (trace: ReadonlyArray<Observation>) =>
    trace.map((observation) =>
      observation.checkpoint === `source write`
        ? {
            ...observation,
            value: {
              ...(observation.value as ConsumerRestartCut),
              read: restartInitialRows,
              events: restartInitialRows,
              publications: [],
            },
          }
        : observation,
    )

  oracleProperty({
    id: `collection-cleanup.direct-restart`,
    law: {
      statement: `A direct subscription survives source cleanup, asks for its data again in the next sync run, and receives each applied source transaction while that acquisition is pending; the acquisition's settlement, resolved or rejected, publishes nothing more.`,
      authority: `ARCHITECTURE.md laws 14 and 15, and the raw publication decision in docs/contributing/oracle-reviews/2026-10-30-raw-collection-publication-decision.md, as stated above`,
      limits: `One key, one on-demand source whose first acquisition answers synchronously, one write while the restart acquisition is pending, and no truncate or reload during it.`,
    },
    // What this oracle owns: public cleanup and the lifecycle behind it, and
    // the surviving subscription's re-acquisition in the next sync run.
    owns: [
      `src/collection/index.ts#CollectionImpl.cleanup`,
      `src/collection/lifecycle.ts`,
      `src/collection/subscription.ts#CollectionSubscription.restartDetachedDemands`,
    ],
    histories: {
      enumerated: directHistories,
      states: [
        `write-during-restart-acquisition`,
        `restart-acquisition-resolve`,
        `restart-acquisition-reject`,
      ],
    },
    label,
    model: expectedConsumerRestart,
    driver: runConsumerRestartHistory,
    check: checkConsumerRestart(directLaw),
    calibrations: [
      {
        name: `rejects a direct subscriber that waits for the restart acquisition before it shows a write`,
        law: directLaw,
        history: { enumerated: 0 },
        corrupt: heldWrite,
      },
    ],
  })

  oracleProperty({
    id: `collection-cleanup.crashed-dependent-restart`,
    law: {
      statement: `A live query left by internal source teardown is crashed from cleanup start, and a source restart, a later source write, and the restart acquisition's settlement leave it crashed, with the rows it showed and no publication.`,
      authority: `ARCHITECTURE.md laws 14, 15 and 16 ("Nothing recovers it in place"), as stated above`,
      limits: `One key, one on-demand source whose first acquisition answers synchronously, one write while the restart acquisition is pending, and a live query that reads the whole source.`,
    },
    // What this oracle owns: public cleanup and the lifecycle behind it, and
    // the live query's crash when a source it reads starts cleanup.
    owns: [
      `src/collection/index.ts#CollectionImpl.cleanup`,
      `src/collection/lifecycle.ts`,
      `src/query/live/collection-config-builder.ts#CollectionConfigBuilder.handleSourceCleanupStart`,
    ],
    histories: {
      enumerated: liveHistories,
      states: [
        `crashed-before-restart`,
        `write-during-restart-acquisition`,
        `restart-acquisition-resolve`,
        `restart-acquisition-reject`,
      ],
    },
    label,
    model: expectedConsumerRestart,
    driver: runConsumerRestartHistory,
    check: checkConsumerRestart(crashedLaw),
    calibrations: [
      {
        name: `rejects a crashed live query that a source restart revives`,
        law: crashedLaw,
        history: { enumerated: 0 },
        corrupt: (trace) =>
          trace.map((observation) =>
            observation.checkpoint === `restart settlement`
              ? {
                  ...observation,
                  value: {
                    ...(observation.value as ConsumerRestartCut),
                    read: restartReplacementRows,
                    status: `ready`,
                  },
                }
              : observation,
          ),
      },
    ],
  })
})
