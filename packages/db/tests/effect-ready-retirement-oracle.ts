/**
 * # A ready notification cannot revive a retired Effect's dependencies
 *
 * Effect disposal closes its processing lifetime before releasing sources.
 * An earlier source's unload may close a live-query dependency and reload a
 * later joined source. That later subscription can announce ready while its
 * own teardown is still pending. The retired Effect must not schedule its
 * closed dependency or produce a host error from that notification.
 *
 * The receiver uses public cleanup, reload and disposal inside a real source
 * publication. A passive subscription wrapper records the actual ready event.
 * captureMicrotaskErrors supplies a controlled queueMicrotask host boundary:
 * it runs the real queued callback and records its thrown value. It removes
 * no process error reporter and fabricates no callback or exception. This
 * evidence concerns the controlled core host, not a browser or framework.
 */
import { fc } from '@fast-check/vitest'
import { vi } from 'vitest'
import {
  Query,
  createCollection,
  createEffect,
  createLiveQueryCollection,
  eq,
  toArray,
} from '../src/index.js'
import { createDeferred } from '../src/deferred.js'
import { pass, violation } from './oracle-property.js'
import { withHistoryCleanup } from './optimistic-history-oracle.js'
import { captureMicrotaskErrors, flushPromises } from './utils.js'
import type { CollectionSubscription } from '../src/collection/subscription.js'
import type { Effect } from '../src/query/effect.js'
import type { LoadSubsetOptions, SyncConfig } from '../src/types.js'
import type { Observation } from './oracle-property.js'

type Row = { id: number; selected: boolean; tag: string }
type Order = `close before ready` | `ready before close`
type History = { width: 1 | 2; order: Order; firstId: number; tag: string }
type Plan = History & { requiredState: string }
type Outcome = `pending` | `fulfilled` | { rejected: string }
type Cut = {
  disposed: boolean
  disposal: Outcome
  dependencyCleanup: Outcome
  joinedReload: Outcome
  dependencyStatus: string
  rootOwners: number
  joinedOwners: number
  dependencyOwners: number
  hostErrors: Array<{ name: string; message: string }>
  sourceErrors: Array<{ name: string; message: string }>
}
const orders: ReadonlyArray<Order> = [
  `close before ready`,
  `ready before close`,
]
const cells = ([1, 2] as const).flatMap((width) =>
  orders.map((order) => ({ width, order })),
)
const statement = `A disposed Effect delivers no new source error or host failure when a joined subscription announces ready during teardown, including after a live-query dependency has already closed.`
const reachLaw = `Each ready-retirement construction reaches a live included dependency, a held joined replay, and disposal from a real publication; the root unload closes the dependency and reloads the joined source in its authored order, producing a real ready event while disposal is active.`
const state = ({ width, order }: Pick<History, `width` | `order`>) =>
  `width ${width}: ${order} during Effect disposal`
const required = new WeakMap<History, string>()
const constructions = cells.flatMap((cell) =>
  Array.from({ length: 5 }, (_, index) => ({
    name: `${state(cell)}/${index}`,
    enters: [state(cell)],
    build(sample: History): History {
      const history = { ...sample, ...cell }
      required.set(history, state(cell))
      return history
    },
  })),
)
const errorRecord = (error: unknown) => ({
  name: error instanceof Error ? error.name : typeof error,
  message: error instanceof Error ? error.message : String(error),
})

/**
 * Two widths vary the root and included demand. Closing the dependency before
 * ready is the target schedule. Ready before close is its causal control: it
 * permits an active dependency when the same retired ready callback runs.
 * Both schedules must dispose without any host failure. IDs and payloads stay
 * generated in every construction. A callback delivered manually, or a reload
 * from inside that source's own sync entry, is outside this legal grammar.
 */
export const effectReadyRetirement = {
  law: {
    statement,
    authority: `The cleanup owner's Effect resource-retirement law; public Effect.dispose and Collection.cleanup({dependents:true}); live-query ARCHITECTURE.md normative laws 14 and 16.`,
    limits: `One ordered on-demand root, a filtered LEFT-joined on-demand source, and an inline include reading a real live-query Collection. Widths one/two, a held joined truncate replay, root unload reentry, and disposal inside an independent Collection's change publication. Compares public disposal/cleanup/reload outcomes, released ownership and controlled queued-host errors. No observer-count, general scheduler-work-count, provider, framework or arbitrary host claim.`,
  },
  histories: {
    arbitrary: fc.record({
      width: fc.constantFrom(1 as const, 2 as const),
      order: fc.constantFrom(...orders),
      firstId: fc.integer({ min: 1, max: 100 }),
      tag: fc.string({ maxLength: 16 }),
    }),
    runs: 20,
    fixedSeeds: [2326],
    states: cells.map(state),
    constructed: constructions,
  },
  resolve(history: History): Plan {
    return {
      ...history,
      requiredState: required.get(history) ?? state(history),
    }
  },
  model(): Cut {
    // Retirement ends the consumer's processing authority. Closing a source
    // before or after its last ready notification changes no allowed teardown
    // outcome and cannot authorize fresh work for that retired consumer.
    return {
      disposed: true,
      disposal: `fulfilled`,
      dependencyCleanup: `fulfilled`,
      joinedReload: `fulfilled`,
      dependencyStatus: `cleaned-up`,
      rootOwners: 0,
      joinedOwners: 0,
      dependencyOwners: 0,
      hostErrors: [],
      sourceErrors: [],
    }
  },
  async driver(
    plan: Plan,
    observe: (checkpoint: string, value: unknown) => void,
  ) {
    const rows: Array<Row> = Array.from(
      { length: plan.width },
      (_, offset) => ({
        id: plan.firstId + offset,
        selected: true,
        tag: plan.tag,
      }),
    )
    const joinedRun: {
      params?: Parameters<SyncConfig<Row, number>[`sync`]>[0]
    } = {}
    const triggerRun: {
      params?: Parameters<SyncConfig<Row, number>[`sync`]>[0]
    } = {}
    const receipt = {
      holding: false,
      triggerArmed: false,
      retiring: false,
      reentered: false,
      disposedAtUnload: false,
      readyDuringDisposal: false,
      dependencyAtReady: ``,
      publicationTriggered: false,
      rootLoads: 0,
    }
    const pending: Array<{
      options: LoadSubsetOptions
      held: ReturnType<typeof createDeferred<void>>
    }> = []
    const outcomes = {
      disposal: `pending` as Outcome,
      dependencyCleanup: `pending` as Outcome,
      joinedReload: `pending` as Outcome,
    }
    const work: Array<Promise<void>> = []
    const track = (
      name: keyof typeof outcomes,
      operation: () => Promise<void>,
    ) => {
      try {
        work.push(
          operation().then(
            () => {
              outcomes[name] = `fulfilled`
            },
            (error: unknown) => {
              outcomes[name] = { rejected: errorRecord(error).message }
            },
          ),
        )
      } catch (error) {
        outcomes[name] = { rejected: errorRecord(error).message }
      }
    }
    const dependencyRows = createCollection<Row, number>({
      id: `ready-retirement-values-${plan.firstId}`,
      getKey: (row) => row.id,
      gcTime: 0,
      sync: {
        sync(params) {
          params.begin()
          for (const row of rows)
            params.write({ type: `insert`, value: { ...row } })
          params.commit()
          params.markReady()
        },
      },
    })
    const dependency = createLiveQueryCollection((q) =>
      q.from({ value: dependencyRows }),
    )
    const joined = createCollection<Row, number>({
      id: `ready-retirement-joined-${plan.firstId}`,
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      gcTime: 0,
      sync: {
        sync(params) {
          joinedRun.params = params
          // The disposal-time reload writes nothing. It only changes demand
          // readiness, so an ordinary row callback cannot supply the fault.
          if (!receipt.holding) {
            params.begin()
            for (const row of rows)
              params.write({ type: `insert`, value: { ...row } })
            params.commit()
          }
          params.markReady()
          return {
            loadSubset(options) {
              if (!receipt.holding) return true
              const held = createDeferred<void>()
              pending.push({ options, held })
              return held.promise
            },
          }
        },
      },
    })
    let effect: Effect | undefined
    const root = createCollection<Row, number>({
      id: `ready-retirement-root-${plan.firstId}`,
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      autoIndex: `off`,
      gcTime: 0,
      sync: {
        sync(params) {
          params.begin()
          for (const row of rows)
            params.write({ type: `insert`, value: { ...row } })
          params.commit()
          params.markReady()
          return {
            loadSubset() {
              receipt.rootLoads++
              return true
            },
            unloadSubset() {
              if (!receipt.retiring || receipt.reentered) return
              receipt.reentered = true
              receipt.disposedAtUnload = effect?.disposed === true
              const close = () =>
                track(`dependencyCleanup`, () =>
                  dependency.cleanup({ dependents: true }),
                )
              const ready = () => track(`joinedReload`, () => joined.reload())
              if (plan.order === `close before ready`) {
                close()
                ready()
              } else {
                ready()
                close()
              }
            },
          }
        },
      },
    })
    const trigger = createCollection<Row, number>({
      id: `ready-retirement-trigger-${plan.firstId}`,
      getKey: (row) => row.id,
      gcTime: 0,
      sync: {
        sync(params) {
          triggerRun.params = params
          params.begin()
          params.write({ type: `insert`, value: { ...rows[0]! } })
          params.commit()
          params.markReady()
        },
      },
    })
    const triggerSubscription = trigger.subscribeChanges(
      () => {
        if (!receipt.triggerArmed || !effect) return
        receipt.triggerArmed = false
        receipt.publicationTriggered = true
        receipt.retiring = true
        track(`disposal`, () => effect!.dispose())
      },
      { includeInitialState: false },
    )
    const joinedObserved: { subscription?: CollectionSubscription } = {}
    const readyObservers: Array<() => void> = []
    const subscribe = joined.subscribeChanges.bind(joined)
    const subscribeSpy = vi
      .spyOn(joined, `subscribeChanges`)
      .mockImplementation((callback, options) => {
        const subscription = subscribe(callback, options)
        joinedObserved.subscription = subscription
        readyObservers.push(
          subscription.on(`status:ready`, () => {
            if (!receipt.retiring || !effect?.disposed) return
            receipt.readyDuringDisposal = true
            receipt.dependencyAtReady = dependency.status
          }),
        )
        return subscription
      })
    const sourceErrors: Array<{ name: string; message: string }> = []
    const host = captureMicrotaskErrors()
    await withHistoryCleanup(
      async () => {
        try {
          effect = createEffect({
            query: (q) =>
              q
                .from({ root })
                .leftJoin({ joined }, ({ root: row, joined: marker }) =>
                  eq(row.id, marker.id),
                )
                .where(({ joined: marker }) => eq(marker.selected, true))
                .orderBy(({ root: row }) => row.id)
                .limit(plan.width)
                .select(({ root: row }) => ({
                  id: row.id,
                  values: toArray(
                    new Query()
                      .from({ item: dependency })
                      .where(({ item }) => eq(item.id, row.id))
                      .select(({ item }) => ({ id: item.id, tag: item.tag })),
                  ),
                })),
            onBatch() {},
            onSourceError(error) {
              sourceErrors.push(errorRecord(error))
            },
          })
        } catch (error) {
          observe(`ready retirement`, { admissionFailure: errorRecord(error) })
          return
        }
        await flushPromises()
        const entryReached =
          !effect.disposed &&
          dependency.status === `ready` &&
          dependency.subscribers.some(({ kind }) => kind === `effect`) &&
          receipt.rootLoads > 0
        receipt.holding = true
        const current = joinedRun.params
        const signal = triggerRun.params
        if (!current || !signal)
          throw new Error(
            `The ready-retirement fixture did not start its producers`,
          )
        current.begin()
        current.truncate()
        await current.commit()
        await flushPromises()
        const heldReached =
          pending.some(
            ({ held, options }) =>
              held.isPending() && options.signal?.aborted === false,
          ) && joinedObserved.subscription?.status === `loadingSubset`
        receipt.triggerArmed = true
        signal.begin()
        signal.write({
          type: `update`,
          value: { ...rows[0]!, tag: `${plan.tag}:dispose` },
        })
        await signal.commit()
        await Promise.all(work)
        await flushPromises()
        const orderReached =
          receipt.dependencyAtReady ===
          (plan.order === `close before ready` ? `cleaned-up` : `ready`)
        if (
          entryReached &&
          heldReached &&
          receipt.publicationTriggered &&
          receipt.reentered &&
          receipt.disposedAtUnload &&
          receipt.readyDuringDisposal &&
          orderReached
        )
          observe(`reach`, state(plan))
        observe(`queued host diagnostics`, [...host.errors])
        observe(`ready retirement`, {
          disposed: effect.disposed,
          ...outcomes,
          dependencyStatus: dependency.status,
          rootOwners: root.subscriberCount,
          joinedOwners: joined.subscriberCount,
          dependencyOwners: dependency.subscriberCount,
          hostErrors: host.errors.map(errorRecord),
          sourceErrors: sourceErrors.map((error) => ({ ...error })),
        } satisfies Cut)
      },
      () => [
        () => {
          host.restore()
          receipt.retiring = false
          for (const { held } of pending) held.resolve()
        },
        () => subscribeSpy.mockRestore(),
        ...readyObservers.map((off) => () => off()),
        () => triggerSubscription.unsubscribe(),
        () => effect?.dispose(),
        () => root.cleanup({ dependents: true }),
        () => joined.cleanup({ dependents: true }),
        () => dependency.cleanup({ dependents: true }),
        () => dependencyRows.cleanup({ dependents: true }),
        () => trigger.cleanup({ dependents: true }),
      ],
    )
  },
  check(plan: Plan, trace: ReadonlyArray<Observation>, expected: Cut) {
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `ready retirement`,
    )?.value
    if (JSON.stringify(actual) !== JSON.stringify(expected))
      return violation(
        `ready retirement`,
        `A retired ready callback changed public teardown, ownership or queued-host outcomes.`,
        statement,
        { actual, expected },
      )
    if (
      !trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `reach` && value === plan.requiredState,
      )
    )
      return violation(
        `ready retirement reach`,
        `The real dependency, held joined replay, publication disposal and authored ready/cleanup order were not all reached.`,
        reachLaw,
      )
    return pass
  },
  calibrations: [
    ...constructions.map(({ name }) => ({
      name: `${name}: missing actual ready-retirement reach`,
      law: reachLaw,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
    ...cells.map((cell) => ({
      name: `${state(cell)}: queued failure after retirement`,
      law: statement,
      history: { constructed: `${state(cell)}/0` },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) =>
          entry.checkpoint === `ready retirement`
            ? {
                ...entry,
                value: {
                  ...(entry.value as Cut),
                  hostErrors: [{ name: `Error`, message: `closed dependency` }],
                },
              }
            : entry,
        ),
    })),
  ],
}
