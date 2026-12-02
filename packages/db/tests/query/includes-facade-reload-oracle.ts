import { createCollection } from '../../src/collection/index.js'
import { createDeferred } from '../../src/deferred.js'
import { eq, include } from '../../src/query/index.js'
import { liveQueryCollectionOptions } from '../../src/query/live-query-collection.js'
import {
  whenSyncAccepted,
  withAcceptedReceipt,
} from '../../src/sync-receipt.js'
import { withOracleCleanup } from '../oracle-cleanup.js'
import type { Collection } from '../../src/collection/index.js'
import type { SyncConfig } from '../../src/types.js'
import type { Observation } from '../oracle-property.js'

/**
 * An affected Collection facade's reload composes with the coherent
 * publication law. Once a graph result applies, callbacks and the root
 * applied receipt read that complete result. Until then, reads retain the
 * prior public snapshot. See ARCHITECTURE.md, Coherent publication, and the
 * public Collection.reload contract. Reload fulfillment is outside this law.
 *
 * A wrapping sync holds the initial root offer. Its row references a loading
 * facade. A direct eager subscription requests rows there, then a reload
 * detaches its demand. When the first publication makes the facade ready,
 * the subscription reports loadingSubset. The history starts a second reload
 * immediately or on a microtask from this callback. The subscription
 * becomes ready when the second reload retires that run. A source write
 * from this ready callback may apply immediately or after the reload returns.
 *
 * A held initial offer can also activate an empty facade. The reload's first
 * health callback forwards that offer before the reload method returns.
 * Activation needs readiness even though it has no facade rows to install.
 */
export const facadeReloadCases = [
  {
    scenario: 'same-turn facade reload receives root-bearing output',
    queued: false,
    rootOutput: true,
  },
  {
    scenario: 'same-turn facade reload receives child-only output',
    queued: false,
    rootOutput: false,
  },
  {
    scenario: 'queued facade reload receives root-bearing output',
    queued: true,
    rootOutput: true,
  },
  {
    scenario: 'queued facade reload receives child-only output',
    queued: true,
    rootOutput: false,
  },
  {
    scenario: 'reload health callback receives root-bearing output',
    queued: false,
    rootOutput: true,
    health: true,
  },
  {
    scenario: 'reload health callback receives child-only output',
    queued: false,
    rootOutput: false,
    health: true,
  },
  {
    scenario: 'empty facade activation from reload health',
    queued: false,
    rootOutput: true,
    activation: true,
  },
] as const

type ReloadPlan = (typeof facadeReloadCases)[number]
type ReloadInput = { keyOffset: number; value: number }
type Row = { id: number; value: number }
type SourceRow = Row & { kind: 'parent' | 'child'; group: number }
type Snapshot = {
  base: [number | null, number | null]
  rows: [number | null, number | null]
  sameFacade: boolean
  facadeStatus: string
  facadeRowCounts?: [number, number]
}
type Changes = Array<{
  type: string
  key: string | number
  value: number
  previousValue: number | null
  sameFacade?: boolean
}>
type Delivery = { snapshot: Snapshot; changes: Changes }
type Receipt = {
  result: string
  snapshot: Snapshot
  rootEvents: number
  facadeEvents: number
  readyEvents?: number
}

export const facadeReloadBaseline = 'the facade baseline before reload'
export const facadeReloadWrite =
  'the published facade callback writes inside reload'
export const facadeReloadStart = 'the facade reload method starts'
export const facadeReloadActivation =
  'reload health forwards the initial empty facade offer'
const secondReload = 'the second facade reload returns'
const afterWrite = 'the reentrant source commit returns'
const rootDeliveries = 'root callbacks for the graph result'
const facadeDeliveries = 'facade callbacks for the graph result'
const atReceipts = 'root applied receipts for the graph result'
const afterApplication = 'after the reentrant graph work settles'
const activationReadiness = 'first readiness of the empty facade'
const activationAcceptance = 'acceptance of the initial empty facade offer'

function publicSnapshot(
  facadeStatus: 'loading' | 'ready',
  root: number | null,
  child: number | null,
): Snapshot {
  return {
    base: [root, child],
    rows: [root, child],
    sameFacade: facadeStatus === 'ready',
    facadeStatus,
  }
}

// Recompute the new result from the author's rows. At source commit return
// the graph can show the prior snapshot or the new one. Publications record
// the new rows, with every callback delivered before the root receipt.
function isHealthReload(plan: ReloadPlan): boolean {
  return 'health' in plan
}

function emptyFacadeSnapshot(
  status: 'loading' | 'ready',
  value: number | null,
): Snapshot {
  return { ...publicSnapshot(status, value, null), facadeRowCounts: [0, 0] }
}

export function modelFacadeReload(
  { keyOffset, value }: ReloadInput,
  plan: ReloadPlan,
): Array<Observation & { alternatives?: Array<unknown> }> {
  const { queued, rootOutput } = plan
  if ('activation' in plan) {
    const offered = emptyFacadeSnapshot('loading', null)
    const applied = emptyFacadeSnapshot('ready', value)
    return [
      { checkpoint: facadeReloadBaseline, value: offered },
      {
        checkpoint: facadeReloadActivation,
        value: { snapshot: offered, reloading: true, reloadReturned: false },
      },
      {
        checkpoint: rootDeliveries,
        value: [
          {
            snapshot: applied,
            changes: [
              {
                type: 'insert',
                key: keyOffset + 1,
                value,
                previousValue: null,
                sameFacade: true,
              },
            ],
          },
        ],
      },
      { checkpoint: facadeDeliveries, value: [] },
      { checkpoint: activationReadiness, value: [applied] },
      { checkpoint: activationAcceptance, value: 'fulfilled' },
      {
        checkpoint: atReceipts,
        value: [
          {
            result: 'fulfilled',
            snapshot: applied,
            rootEvents: 1,
            facadeEvents: 0,
            readyEvents: 1,
          },
        ],
      },
      { checkpoint: afterApplication, value: applied },
    ]
  }
  const health = isHealthReload(plan)
  const prior = publicSnapshot('ready', 0, 0)
  const next = publicSnapshot('ready', rootOutput ? value : 0, value + 1)
  return [
    {
      checkpoint: facadeReloadBaseline,
      value: health ? prior : publicSnapshot('loading', null, null),
    },
    {
      checkpoint: facadeReloadStart,
      value: { forwardInitialReturned: health || queued },
    },
    {
      checkpoint: facadeReloadWrite,
      value: { snapshot: prior, reloading: true, reloadReturned: false },
    },
    ...(health
      ? []
      : [{ checkpoint: secondReload, value: { distinct: true } }]),
    {
      checkpoint: rootDeliveries,
      value: rootOutput
        ? [
            {
              snapshot: next,
              changes: [
                { type: 'update', key: keyOffset + 1, value, previousValue: 0 },
              ],
            },
          ]
        : [],
    },
    {
      checkpoint: facadeDeliveries,
      value: [
        {
          snapshot: next,
          changes: [
            {
              type: 'update',
              key: keyOffset + 2,
              value: value + 1,
              previousValue: 0,
            },
          ],
        },
      ],
    },
    {
      checkpoint: atReceipts,
      value: rootOutput
        ? [
            {
              result: 'fulfilled',
              snapshot: next,
              rootEvents: 1,
              facadeEvents: 1,
            },
          ]
        : [],
    },
    {
      checkpoint: afterWrite,
      value: { outcome: 'returned', snapshot: prior },
      alternatives: [{ outcome: 'returned', snapshot: next }],
    },
    { checkpoint: afterApplication, value: next },
  ]
}

// The wrapping sync and direct subscription supply production observations.
// A wrong row or receipt does not by itself imply a failure to reach reload.
export function reachedFacadeReload(
  plan: ReloadPlan,
  trace: ReadonlyArray<Observation>,
): boolean {
  const health = isHealthReload(plan)
  const privateFacade = trace.find(
    ({ checkpoint }) => checkpoint === facadeReloadBaseline,
  )?.value as Snapshot | undefined
  if ('activation' in plan) {
    const forwarding = trace.find(
      ({ checkpoint }) => checkpoint === facadeReloadActivation,
    )?.value as
      | { snapshot: Snapshot; reloading: boolean; reloadReturned: boolean }
      | undefined
    return Boolean(
      privateFacade?.facadeStatus === 'loading' &&
      privateFacade.sameFacade === false &&
      privateFacade.facadeRowCounts?.every((count) => count === 0) &&
      forwarding?.snapshot.facadeStatus === 'loading' &&
      forwarding.snapshot.sameFacade === false &&
      forwarding.snapshot.facadeRowCounts?.every((count) => count === 0) &&
      forwarding.reloading &&
      !forwarding.reloadReturned,
    )
  }
  const callback = trace.find(
    ({ checkpoint }) => checkpoint === facadeReloadWrite,
  )?.value as
    | { snapshot: Snapshot; reloading: boolean; reloadReturned: boolean }
    | undefined
  const reload = trace.find(({ checkpoint }) => checkpoint === secondReload)
    ?.value as { distinct: boolean } | undefined
  const start = trace.find(({ checkpoint }) => checkpoint === facadeReloadStart)
    ?.value as { forwardInitialReturned: boolean } | undefined
  return Boolean(
    privateFacade?.facadeStatus === (health ? 'ready' : 'loading') &&
    privateFacade.sameFacade === health &&
    start?.forwardInitialReturned === (health || plan.queued) &&
    callback?.snapshot.facadeStatus === 'ready' &&
    callback.snapshot.sameFacade &&
    callback.reloading &&
    !callback.reloadReturned &&
    (health || reload?.distinct) &&
    trace.some(({ checkpoint }) => checkpoint === afterWrite),
  )
}

export async function driveFacadeReload(
  { keyOffset, value }: ReloadInput,
  plan: ReloadPlan,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const { queued, rootOutput } = plan
  const health = isHealthReload(plan)
  const activation = 'activation' in plan
  const parent: SourceRow = {
    id: keyOffset + 1,
    group: 1,
    kind: 'parent',
    value: activation ? value : 0,
  }
  const child: SourceRow = {
    id: keyOffset + 2,
    group: 1,
    kind: 'child',
    value: 0,
  }
  let writer!: Parameters<SyncConfig<SourceRow>['sync']>[0]
  const source = createCollection<SourceRow>({
    getKey: (row) => row.id,
    sync: {
      rowUpdateMode: 'full',
      sync(params) {
        writer = params
        params.begin()
        for (const row of activation ? [parent] : [parent, child])
          params.write({ type: 'insert', value: row })
        params.commit()
        params.markReady()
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
  let initial = true
  let forwardInitialReturned = false
  let facade: Collection<Row, string | number> | undefined
  let forwardInitial: (() => void) | undefined
  const appliedInitial = createDeferred<void>()
  const rootCallbacks: Array<Delivery> = []
  const facadeCallbacks: Array<Delivery> = []
  const receipts: Array<Receipt> = []
  const readyCallbacks: Array<Snapshot> = []
  let initialAcceptance = 'pending'
  const recordReceipt = (result: string) =>
    receipts.push({
      result,
      snapshot: snapshot(),
      rootEvents: rootCallbacks.length,
      facadeEvents: facadeCallbacks.length,
      ...(activation ? { readyEvents: readyCallbacks.length } : {}),
    })
  // Forward the real begin options, writes and signal unchanged, with
  // distinct acceptance and applied receipts for the initial handoff.
  const root = createCollection({
    ...options,
    sync: {
      ...options.sync,
      sync(params) {
        let actions: Array<() => void> = []
        return options.sync.sync({
          ...params,
          begin(beginOptions) {
            actions.push(() => params.begin(beginOptions))
          },
          write(change) {
            if (initial && change.type === 'insert')
              facade = change.value.children
            actions.push(() => params.write(change))
          },
          commit(signal) {
            const current = actions
            actions = []
            const forwardCommit = () => {
              for (const action of current) action()
              return params.commit(signal)
            }
            if (initial) {
              initial = false
              if (health) {
                const receipt = forwardCommit()
                forwardInitialReturned = true
                return receipt
              }
              const accepted = createDeferred<void>()
              forwardInitial = () => {
                try {
                  const receipt = forwardCommit()
                  if (activation) {
                    const acceptance = whenSyncAccepted(receipt)
                    const accept = () => {
                      initialAcceptance = 'fulfilled'
                      accepted.resolve()
                    }
                    const rejectAcceptance = (error: unknown) => {
                      initialAcceptance = 'rejected'
                      accepted.reject(error)
                    }
                    const apply = () => {
                      recordReceipt('fulfilled')
                      appliedInitial.resolve()
                    }
                    const rejectApplication = (error: unknown) => {
                      recordReceipt(String(error))
                      appliedInitial.reject(error)
                    }
                    if (acceptance === true) accept()
                    else void acceptance.then(accept, rejectAcceptance)
                    if (receipt === true) apply()
                    else void receipt.then(apply, rejectApplication)
                    return
                  }
                  void Promise.resolve(whenSyncAccepted(receipt)).then(
                    () => accepted.resolve(),
                    accepted.reject,
                  )
                  void Promise.resolve(receipt).then(
                    () => appliedInitial.resolve(),
                    appliedInitial.reject,
                  )
                } catch (error) {
                  if (activation) {
                    initialAcceptance = 'rejected'
                    recordReceipt(String(error))
                  }
                  accepted.reject(error)
                  appliedInitial.reject(error)
                }
              }
              return withAcceptedReceipt(
                appliedInitial.promise,
                accepted.promise,
              )
            }
            const receipt = forwardCommit()
            if (receipt === true) recordReceipt('fulfilled')
            else
              void receipt.then(
                () => recordReceipt('fulfilled'),
                (error: unknown) => recordReceipt(String(error)),
              )
            return receipt
          },
        })
      },
    },
  })
  const snapshot = (): Snapshot => ({
    base: [
      root.base.get(parent.id)?.value ?? null,
      facade?.base.get(child.id)?.value ?? null,
    ],
    rows: [
      root.get(parent.id)?.value ?? null,
      facade?.get(child.id)?.value ?? null,
    ],
    sameFacade:
      facade !== undefined &&
      root.base.get(parent.id)?.children === facade &&
      (!activation || root.get(parent.id)?.children === facade),
    facadeStatus: facade?.status ?? 'absent',
    ...(activation && facade
      ? { facadeRowCounts: [facade.base.size, facade.size] as [number, number] }
      : {}),
  })
  function record(
    received: Array<Delivery>,
    baselineKey: number,
    changes: Changes,
  ) {
    const current = snapshot()
    // The initial offer and the eager subscription's initial snapshot can
    // deliver this exact insertion. Every other nonempty batch remains.
    if (
      changes.length === 0 ||
      (!health &&
        !activation &&
        current.base.every((value) => value === 0) &&
        changes.length === 1 &&
        changes[0]!.type === 'insert' &&
        changes[0]!.key === baselineKey &&
        changes[0]!.value === 0 &&
        changes[0]!.previousValue === null)
    )
      return
    received.push({ snapshot: current, changes })
  }
  function projectChange({
    type,
    key,
    value: row,
    previousValue,
  }: {
    type: string
    key: string | number
    value: Row
    previousValue?: Row
  }) {
    return {
      type,
      key,
      value: row.value,
      previousValue: previousValue?.value ?? null,
    }
  }

  let stopRoot: (() => void) | undefined
  let stopFacade: (() => void) | undefined
  let stopHealth: (() => void) | undefined
  let stopReady: (() => void) | undefined
  await withOracleCleanup(async () => {
    await source.preload()
    const preload = root.preload()
    void preload.catch(() => undefined)
    if (health) {
      await preload
      facade = root.get(parent.id)?.children
    }
    if (!facade || (!health && !forwardInitial))
      throw new Error('Expected a Collection facade from the root offer')
    const observedFacade = facade
    const facadeSubscription = observedFacade.subscribeChanges(
      (changes) =>
        record(facadeCallbacks, child.id, changes.map(projectChange)),
      { includeInitialState: !health && !activation },
    )
    stopFacade = () => facadeSubscription.unsubscribe()
    const rootSubscription = root.subscribeChanges(
      (changes) =>
        record(
          rootCallbacks,
          parent.id,
          changes.map((change) => ({
            ...projectChange(change),
            ...(activation
              ? { sameFacade: change.value.children === observedFacade }
              : {}),
          })),
        ),
      { includeInitialState: false },
    )
    stopRoot = () => rootSubscription.unsubscribe()

    if (activation) {
      let forwarding:
        | { snapshot: Snapshot; reloading: boolean; reloadReturned: boolean }
        | undefined
      let reloadReturned = false
      stopReady = observedFacade.onFirstReady(() =>
        readyCallbacks.push(snapshot()),
      )
      stopHealth = observedFacade.on('health:change', () => {
        const reloading = observedFacade.health.reloading === true
        if (forwarding || !reloading) return
        forwarding = { snapshot: snapshot(), reloading, reloadReturned }
        forwardInitial!()
      })
      observe(facadeReloadBaseline, snapshot())
      const reload = observedFacade.reload()
      reloadReturned = true
      void reload.catch(() => undefined)
      await appliedInitial.promise.catch(() => undefined)
      observe(facadeReloadActivation, forwarding ?? null)
      observe(rootDeliveries, rootCallbacks)
      observe(facadeDeliveries, facadeCallbacks)
      observe(activationReadiness, readyCallbacks)
      observe(activationAcceptance, initialAcceptance)
      observe(atReceipts, receipts)
      observe(afterApplication, snapshot())
      return
    }

    let requestedReload = false
    let scheduledReload = false
    let firstReload: Promise<void> | undefined
    let observedReload: Promise<void> | undefined
    let reloadStart: { forwardInitialReturned: boolean } | undefined
    let beforeSource: unknown
    let afterSource: unknown
    const beginObservedReload = () => {
      requestedReload = true
      reloadStart = { forwardInitialReturned }
      observedReload = observedFacade.reload()
      void observedReload.catch(() => undefined)
    }
    const writeSourceDuringReload = () => {
      if (!requestedReload || beforeSource) return
      beforeSource = {
        snapshot: snapshot(),
        reloading: observedFacade.health.reloading === true,
        reloadReturned: observedReload !== undefined,
      }
      let outcome = 'returned'
      try {
        writer.begin()
        if (rootOutput)
          writer.write({ type: 'update', value: { ...parent, value } })
        writer.write({ type: 'update', value: { ...child, value: value + 1 } })
        writer.commit()
      } catch (error) {
        outcome = String(error)
      }
      afterSource = { outcome, snapshot: snapshot() }
    }
    if (health) {
      stopHealth = observedFacade.on('health:change', writeSourceDuringReload)
      observe(facadeReloadBaseline, snapshot())
      beginObservedReload()
    } else {
      facadeSubscription.on('status:change', ({ status }) => {
        if (status === 'loadingSubset' && !scheduledReload) {
          scheduledReload = true
          if (queued) queueMicrotask(beginObservedReload)
          else beginObservedReload()
        }
        if (status === 'ready') writeSourceDuringReload()
      })
      firstReload = observedFacade.reload()
      void firstReload.catch(() => undefined)
      observe(facadeReloadBaseline, snapshot())
      forwardInitial!()
      forwardInitialReturned = true
      await appliedInitial.promise
      await preload
    }
    // A host task drains the scheduled reentry and graph continuations. The
    // facade reload promise itself may still wait and is not awaited here.
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    observe(facadeReloadStart, reloadStart ?? null)
    observe(facadeReloadWrite, beforeSource ?? null)
    if (!health)
      observe(secondReload, {
        distinct:
          observedReload !== undefined && firstReload !== observedReload,
      })
    observe(rootDeliveries, rootCallbacks)
    observe(facadeDeliveries, facadeCallbacks)
    observe(atReceipts, receipts)
    observe(afterWrite, afterSource ?? null)
    observe(afterApplication, snapshot())
  }, [
    () => stopHealth?.(),
    () => stopReady?.(),
    () => stopRoot?.(),
    () => stopFacade?.(),
    () => root.cleanup(),
    () => source.cleanup(),
  ])
}
