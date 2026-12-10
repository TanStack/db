/**
 * # Can a live demand lose every way to make progress?
 *
 * A direct on-demand subscription survives cleanup/restart or reload, with or
 * without prior demand. The replacement sync callback optionally commits an
 * empty snapshot and admits a new demand before returning its loader. Once
 * every supplied provider operation and every scheduled host task has ended,
 * the new caller must have fulfilled, subscription readiness must have returned,
 * and public rows must contain the provider's current data for all live demand.
 * Neither an earlier demand nor a snapshot is required to resume that caller.
 *
 * The replacement may announce Collection readiness or leave it loading.
 * On-demand settlement follows the demanded rows, independently of that signal
 * (ARCHITECTURE.md law 10). Law 16 requires reload to replay direct subscriptions; its
 * "Cleanup, restart, and detached waiters" section promises the waiting caller
 * one replay outcome. "Replay participants and failure" makes the new demand
 * part of the open replay. This oracle judges a deadlock at host quiescence,
 * rather than inventing a finite response deadline. No unrelated user action
 * or provider delivery is available after that cut to resume a stranded demand.
 *
 * The normal host keeps native queueMicrotask and Promise semantics. It
 * controls timers and immediates, advances Date and performance together, and
 * crosses a retained real host task after draining work. The delayed host
 * instead postpones queueMicrotask callbacks through
 * large virtual timers. That is a scheduler calibration, not real-host evidence.
 * Infinite timer or microtask activity prevents quiescence and remains a
 * runner/host failure, never a semantic comparison kill. This path has no real
 * I/O or cached native timer aliases that could supply an untracked future input.
 *
 * This controlled core oracle judges direct subscription caller settlement,
 * readiness, and the authored {id, v} row projection. It does not judge virtual
 * fields, intermediate raw publications, real providers, compiled queries,
 * failures, cancellation, or deferred acquisition. The lifecycle grammar owns
 * their corresponding contracts; this companion adds its distinct host cut.
 */
import { fc } from '@fast-check/vitest'
import { vi } from 'vitest'
import { createCollection } from '../src/collection/index.js'
import { createDeferred } from '../src/deferred.js'
import { Func, PropRef, Value } from '../src/query/ir.js'
import { evaluateReferenceExpression } from './reference-expression-oracle.js'
import { pass, violation } from './oracle-property.js'
import { withOracleCleanup } from './utils.js'
import type { CollectionSubscription } from '../src/collection/subscription.js'
import type { Observation } from './oracle-property.js'

type DemandKey = `a` | `b`
type Row = { id: DemandKey; v: number }
export type LoaderQuiescenceHistory = {
  lifecycle: `restart` | `reload`
  host: `native` | `delayed`
  sourceReady: boolean
  retainedDemand: boolean
  replacementSnapshot: boolean
  // The optional prior demand's key; when absent, it only chooses the other
  // key as the new demand and does not imply that a logical owner exists.
  retained: DemandKey
  revision: number
  providerDelay: 0 | 17 | 10_000_000
}
type PublicResult = {
  caller?: `pending` | `fulfilled` | `rejected`
  reload?: `not requested` | `pending` | `fulfilled` | `rejected`
  subscriptionStatus: string
  collectionStatus: string
  rows: Array<Row>
}
type HostQuiescence = {
  pendingTimers: number
  pendingProviderInputs: number
  nativeTaskDrained: boolean
}
type CallbackInput = {
  entered: boolean
  retainedDemand: boolean
  replacementSnapshot: boolean
  sourceReady: boolean
  callerBeforeLoaderReturn: boolean
  callbacks: number
}
const lawName = `live demand is fulfilled when all supplied work has ended`
const longProviderState = `a long finite provider timer finishes before host quiescence`
const profiles = ([`restart`, `reload`] as const).flatMap((lifecycle) =>
  ([`native`, `delayed`] as const).flatMap((host) =>
    [true, false].flatMap((sourceReady) =>
      [true, false].flatMap((retainedDemand) =>
        [true, false].map((replacementSnapshot) => {
          const choices = [
            sourceReady ? `with markReady` : `without markReady`,
            retainedDemand ? `with retained demand` : `without retained demand`,
            replacementSnapshot ? `with snapshot` : `without snapshot`,
          ].join(`, `)
          return {
            lifecycle,
            host,
            sourceReady,
            retainedDemand,
            replacementSnapshot,
            state: `${lifecycle} callback demand reaches ${host} host quiescence ${choices}`,
            construction: `reach ${lifecycle} quiescence with ${host} host ${choices}`,
          }
        }),
      ),
    ),
  ),
)
const profileFor = (history: LoaderQuiescenceHistory) =>
  profiles.find(
    ({ lifecycle, host, sourceReady, retainedDemand, replacementSnapshot }) =>
      lifecycle === history.lifecycle &&
      host === history.host &&
      sourceReady === history.sourceReady &&
      retainedDemand === history.retainedDemand &&
      replacementSnapshot === history.replacementSnapshot,
  )!

export const loaderQuiescenceLaw = {
  statement: `A live demand admitted before a replacement sync returns its loader cannot remain unfulfilled when every scheduled host task and supplied provider operation has ended. Every live demand's current data is public and the subscription is ready at that quiescent cut, with or without prior demand, a replacement snapshot, or source Collection readiness.`,
  authority: `ARCHITECTURE.md laws 10 and 16; Cleanup, restart, and detached waiters; Replay participants and failure; the glossary's reload completion boundary. A request waiting for its loader receives that load's outcome, new demand joins an open replay when one exists, and on-demand source Collection readiness does not gate demand settlement.`,
  limits: `Controlled core/direct on-demand subscription, one new keyed demand and an optional disjoint retained demand, one cleanup/restart or reload, independently optional replacement snapshot and markReady, successful finite provider operations, and a host that becomes quiescent. Timers, intervals, available immediates, Date, and performance are controlled; native Promise jobs and the normal profile's queueMicrotask retain host semantics. There is no real I/O or cached native timer alias on this path. The delayed profile calibrates scheduling freedom. No deadline, exact acquisition count/order, intermediate publication, virtual-field, provider, framework, failure, cancellation, or deferred-acquisition claim.`,
}

/**
 * These are command histories with a fixed legal shape and generated boundary
 * conditions. Swapping retained demand reconstructs either key as the new one.
 * Restart and reload differ in public Collection status transitions. The
 * replacement source either calls markReady or leaves its first load open;
 * removing that axis would admit a repair that waits for source readiness.
 * Prior demand and a replacement snapshot vary independently. Without prior
 * demand there need not be a replay to resume; without a snapshot no truncate
 * callback can supply the missing trigger. Removing either axis admits a
 * repair that resumes a new caller only through that unrelated event.
 * Only the initial sync run always announces Collection readiness. The native
 * and delayed hosts distinguish a lost resumption capability from slow queued
 * work. Zero, small, and large provider delays include a synchronous scheduling
 * boundary and reject a check that samples after one turn or one fixed duration.
 * Revisions vary authored data, so a retained old row cannot masquerade as the
 * replacement. An aborted/released demand or an unresolved provider promise
 * would remove this successful-quiescence premise and is not generated here.
 */
export const loaderQuiescenceHistories = {
  arbitrary: fc.record({
    lifecycle: fc.constantFrom(`restart` as const, `reload` as const),
    host: fc.constantFrom(`native` as const, `delayed` as const),
    sourceReady: fc.boolean(),
    retainedDemand: fc.boolean(),
    replacementSnapshot: fc.boolean(),
    retained: fc.constantFrom(`a` as const, `b` as const),
    revision: fc.integer({ min: 2, max: 100 }),
    providerDelay: fc.constantFrom(
      0 as const,
      17 as const,
      10_000_000 as const,
    ),
  }),
  runs: 8,
  fixedSeeds: [20261130],
  states: [...profiles.map(({ state }) => state), longProviderState],
  constructed: profiles.map(
    ({
      lifecycle,
      host,
      sourceReady,
      retainedDemand,
      replacementSnapshot,
      state,
      construction,
    }) => ({
      name: construction,
      enters: [state, longProviderState],
      build: (history: LoaderQuiescenceHistory): LoaderQuiescenceHistory => ({
        ...history,
        lifecycle,
        host,
        sourceReady,
        retainedDemand,
        replacementSnapshot,
        providerDelay: 10_000_000,
      }),
    }),
  ),
  fixed: [
    {
      name: `a reload strands the demand admitted after its snapshot`,
      history: {
        lifecycle: `reload`,
        host: `native`,
        sourceReady: true,
        retainedDemand: true,
        replacementSnapshot: true,
        retained: `a`,
        revision: 2,
        providerDelay: 17,
      } satisfies LoaderQuiescenceHistory,
    },
    {
      name: `a restart fulfills the demand admitted after its snapshot`,
      history: {
        lifecycle: `restart`,
        host: `native`,
        sourceReady: true,
        retainedDemand: true,
        replacementSnapshot: true,
        retained: `a`,
        revision: 2,
        providerDelay: 10_000_000,
      } satisfies LoaderQuiescenceHistory,
    },
    {
      name: `a reload admits its first demand before returning its loader`,
      history: {
        lifecycle: `reload`,
        host: `native`,
        sourceReady: true,
        retainedDemand: false,
        replacementSnapshot: false,
        retained: `a`,
        revision: 2,
        providerDelay: 17,
      } satisfies LoaderQuiescenceHistory,
    },
  ],
}

/**
 * The reference is a projection of admitted logical demand and authored source
 * data, not a replay machine. Cleanup/restart and reload end with the new demand
 * plus any retained demand, and their provider's current rows. A restart whose
 * source never announced readiness leaves Collection status loading. A reload
 * keeps the earlier ready status. Neither status changes the caller, rows, or
 * subscription readiness owed by the completed demand. A reload also creates
 * the public reload promise that this projection observes. When neither a
 * replacement snapshot nor markReady occurs, that promise remains pending even
 * though every demanded subset has loaded. The source has supplied neither of
 * the reload contract's completion signals. That does not hold subset callers.
 * The provider can serve either demand first or combine requests; counts and
 * source call order do not appear in the expected result.
 */
export function expectedLoaderQuiescence({
  history,
}: {
  history: LoaderQuiescenceHistory
}) {
  const rows = (keys: ReadonlyArray<DemandKey>, revision: number) =>
    keys
      .map((id) => ({ id, v: revision }))
      .sort((left, right) => left.id.localeCompare(right.id))
  const fresh: DemandKey = history.retained === `a` ? `b` : `a`
  const expected: Array<{
    checkpoint: string
    value: PublicResult | CallbackInput
  }> = [
    {
      checkpoint: `initial public result`,
      value: {
        subscriptionStatus: `ready`,
        collectionStatus: `ready`,
        rows: rows(
          history.retainedDemand ? [history.retained] : [],
          history.revision - 1,
        ),
      } satisfies PublicResult,
    },
    {
      checkpoint: `replacement callback input`,
      value: {
        entered: true,
        retainedDemand: history.retainedDemand,
        replacementSnapshot: history.replacementSnapshot,
        sourceReady: history.sourceReady,
        callerBeforeLoaderReturn: true,
        callbacks: 1,
      } satisfies CallbackInput,
    },
    {
      checkpoint: `quiescent public result`,
      value: {
        caller: `fulfilled`,
        reload:
          history.lifecycle !== `reload`
            ? `not requested`
            : history.replacementSnapshot || history.sourceReady
              ? `fulfilled`
              : `pending`,
        subscriptionStatus: `ready`,
        collectionStatus:
          history.lifecycle === `restart` && !history.sourceReady
            ? `loading`
            : `ready`,
        rows: rows(
          history.retainedDemand ? [`a`, `b`] : [fresh],
          history.revision,
        ),
      } satisfies PublicResult,
    },
  ]
  return expected
}

/**
 * Driver-controlled inputs are the sync callbacks, provider promises and timer
 * callbacks. There is no remote I/O, spontaneous data delivery or user suffix.
 * GC is disabled while the direct subscription remains attached. Production
 * sees controlled timers, intervals and available immediates. Date and
 * performance advance with those timers, so an absolute-deadline strategy sees
 * one coherent clock. The retained real timer creates a recorder cut and cannot
 * be used by production to hide outstanding work. This path uses no cached
 * node:timers aliases, remote I/O, or other untracked future-input mechanism.
 *
 * runAllTimersAsync drains every finite virtual timer regardless of delay.
 * The real task then lets native Promise and queueMicrotask callbacks drain.
 * If they schedule more timers, the driver drains those too. Zero timers after
 * that task and zero unsettled provider inputs establish the comparison cut.
 * Loop limits only protect the runner; exhausting one throws outside the law
 * check and never converts infinite scheduled activity into a semantic kill.
 */
export async function driveLoaderQuiescence(
  { history }: { history: LoaderQuiescenceHistory },
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const realSetTimeout = globalThis.setTimeout.bind(globalThis)
  vi.useFakeTimers({
    toFake: [
      `setTimeout`,
      `clearTimeout`,
      `setInterval`,
      `clearInterval`,
      `Date`,
      `performance`,
      ...(typeof globalThis.setImmediate === `function`
        ? ([`setImmediate`, `clearImmediate`] as const)
        : []),
    ],
    loopLimit: 1_000,
  })
  vi.setSystemTime(0)
  const nativeQueueMicrotask = globalThis.queueMicrotask.bind(globalThis)
  const delayedHost =
    history.host === `delayed`
      ? vi
          .spyOn(globalThis, `queueMicrotask`)
          .mockImplementation((callback) => {
            setTimeout(() => nativeQueueMicrotask(callback), 1_000_000)
          })
      : undefined
  const provider = new Set<ReturnType<typeof createDeferred<void>>>()
  let subscription: CollectionSubscription | undefined
  let cleanupCollection: (() => Promise<void>) | undefined
  let pendingProviderInputs = 0
  let longProviderFinished = false
  let syncRuns = 0
  let replacementMarkedReady = false
  let replacementSnapshotCommitted = false
  let retainedDemandAdmitted = false
  let replacementCallbackOpen = false
  let caller: NonNullable<PublicResult[`caller`]> = `pending`
  let reload: NonNullable<PublicResult[`reload`]> = `not requested`
  let callbacks = 0
  let admissionBeforeLoaderReturn = false
  let currentProviderCalls = 0
  const fresh: DemandKey = history.retained === `a` ? `b` : `a`
  const where = {
    a: new Func(`eq`, [new PropRef([`id`]), new Value(`a`)]),
    b: new Func(`eq`, [new PropRef([`id`]), new Value(`b`)]),
  }
  const quiesce = async (): Promise<HostQuiescence> => {
    for (let turns = 0; turns < 20; turns++) {
      await vi.runAllTimersAsync()
      await new Promise<void>((resolve) => realSetTimeout(resolve, 0))
      if (vi.getTimerCount() === 0) {
        if (pendingProviderInputs !== 0)
          throw new Error(
            `The controlled provider still has outstanding input at the proposed quiescent cut`,
          )
        return {
          pendingTimers: 0,
          pendingProviderInputs: 0,
          nativeTaskDrained: true,
        }
      }
    }
    throw new Error(`The controlled host did not become quiescent`)
  }
  try {
    await withOracleCleanup(async () => {
      const collection = createCollection<Row, DemandKey>({
        getKey: (row) => row.id,
        syncMode: `on-demand`,
        gcTime: 0,
        sync: {
          sync: (operations) => {
            const run = syncRuns++
            if (run > 0) {
              if (history.replacementSnapshot) {
                operations.begin({ snapshot: true })
                operations.commit()
                replacementSnapshotCommitted = true
              }
              replacementCallbackOpen = true
              subscription!.requestSnapshot({
                where: where[fresh],
                onLoadSubsetResult: (returned) => {
                  callbacks++
                  admissionBeforeLoaderReturn =
                    replacementCallbackOpen &&
                    returned instanceof Promise &&
                    currentProviderCalls === 0
                  void Promise.resolve(returned).then(
                    () => {
                      caller = `fulfilled`
                    },
                    () => {
                      caller = `rejected`
                    },
                  )
                },
              })
              replacementCallbackOpen = false
            }
            if (run === 0 || history.sourceReady) {
              operations.markReady()
              if (run > 0) replacementMarkedReady = true
            }
            if (run > 0) {
              const input: CallbackInput = {
                entered: true,
                retainedDemand: retainedDemandAdmitted,
                replacementSnapshot: replacementSnapshotCommitted,
                sourceReady: replacementMarkedReady,
                callerBeforeLoaderReturn: admissionBeforeLoaderReturn,
                callbacks,
              }
              observe(`replacement callback input`, input)
            }
            return {
              loadSubset: (options) => {
                if (run > 0) currentProviderCalls++
                const keys: ReadonlyArray<DemandKey> =
                  run === 0
                    ? history.retainedDemand
                      ? [history.retained]
                      : []
                    : history.retainedDemand
                      ? [`a`, `b`]
                      : [fresh]
                const sourceRows = keys.map((id) => ({
                  id,
                  v: history.revision - (run === 0 ? 1 : 0),
                }))
                operations.begin()
                for (const row of sourceRows) {
                  if (
                    options.where &&
                    evaluateReferenceExpression(options.where, row) !== true
                  )
                    continue
                  operations.write({
                    type: collection.base.has(row.id) ? `update` : `insert`,
                    value: { ...row },
                  })
                }
                const receipt = operations.commit()
                if (run === 0) return receipt
                const deferred = createDeferred<void>()
                provider.add(deferred)
                pendingProviderInputs++
                setTimeout(() => {
                  void Promise.resolve(receipt).then(
                    () => {
                      pendingProviderInputs--
                      longProviderFinished ||=
                        history.providerDelay >= 1_000_000
                      deferred.resolve()
                    },
                    (error: unknown) => {
                      pendingProviderInputs--
                      deferred.reject(error)
                    },
                  )
                }, history.providerDelay)
                return deferred.promise
              },
            }
          },
        },
      })
      cleanupCollection = () => collection.cleanup()
      subscription = collection.subscribeChanges(() => {}, {
        includeInitialState: false,
      })
      const publicResult = (includeCaller: boolean): PublicResult => ({
        ...(includeCaller ? { caller, reload } : {}),
        subscriptionStatus: subscription!.status,
        collectionStatus: collection.status,
        rows: [...collection.values()]
          .map(({ id, v }) => ({ id, v }))
          .sort((left, right) => left.id.localeCompare(right.id)),
      })
      if (history.retainedDemand) {
        subscription.requestSnapshot({ where: where[history.retained] })
        retainedDemandAdmitted = true
      } else {
        collection.startSyncImmediate()
      }
      await quiesce()
      observe(`initial public result`, publicResult(false))
      if (history.lifecycle === `restart`) {
        await collection.cleanup()
        collection.startSyncImmediate()
      } else {
        reload = `pending`
        void collection.reload().then(
          () => {
            reload = `fulfilled`
          },
          () => {
            reload = `rejected`
          },
        )
      }
      const host = await quiesce()
      observe(`host quiescence`, host)
      observe(`quiescent public result`, publicResult(true))
      if (
        syncRuns > 1 &&
        callbacks === 1 &&
        admissionBeforeLoaderReturn &&
        replacementMarkedReady === history.sourceReady &&
        retainedDemandAdmitted === history.retainedDemand &&
        replacementSnapshotCommitted === history.replacementSnapshot
      )
        observe(profileFor(history).state, true)
      if (longProviderFinished) observe(longProviderState, true)
    }, [
      () => {
        for (const deferred of provider) deferred.resolve()
      },
      () => subscription?.unsubscribe(),
      () => cleanupCollection?.(),
    ])
  } finally {
    delayedHost?.mockRestore()
    vi.useRealTimers()
  }
}

// These projections contain only primitive fields and finite arrays. Comparing
// their complete encoding preserves missing rows, values, and readiness without
// importing Collection's row or participant comparison machinery.
export function checkLoaderQuiescence(
  { history }: { history: LoaderQuiescenceHistory },
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof expectedLoaderQuiescence>,
) {
  const host = trace.filter(
    ({ checkpoint }) => checkpoint === `host quiescence`,
  )
  if (
    host.length !== 1 ||
    JSON.stringify(host[0]!.value) !==
      JSON.stringify({
        pendingTimers: 0,
        pendingProviderInputs: 0,
        nativeTaskDrained: true,
      })
  )
    return violation(
      `host quiescence premise`,
      `The comparison lacks a host cut with no remaining supplied input`,
      lawName,
    )
  // Missing provider work is one defect this law judges. Compare the promised
  // public result before reach: zero acquisitions must not hide a stranded
  // caller behind the absent long-provider-timer premise.
  for (const { checkpoint, value } of expected) {
    const actual = trace.filter((entry) => entry.checkpoint === checkpoint)
    if (
      actual.length !== 1 ||
      JSON.stringify(actual[0]!.value) !== JSON.stringify(value)
    )
      return violation(
        checkpoint,
        `Expected ${JSON.stringify(value)}; observed ${JSON.stringify(actual.map((entry) => entry.value))}`,
        lawName,
      )
  }
  for (const state of [
    profileFor(history).state,
    ...(history.providerDelay >= 1_000_000 ? [longProviderState] : []),
  ])
    if (
      !trace.some(
        ({ checkpoint, value }) => checkpoint === state && value === true,
      )
    )
      return violation(
        `loader quiescence reach`,
        `Missing state: ${state}`,
        lawName,
      )
  return pass
}

export const reachedLoaderQuiescence = (
  _plan: unknown,
  trace: ReadonlyArray<Observation>,
) =>
  trace
    .filter(
      ({ checkpoint, value }) =>
        value === true &&
        (checkpoint === longProviderState ||
          profiles.some(({ state }) => checkpoint === state)),
    )
    .map(({ checkpoint }) => checkpoint)

export const loaderQuiescenceCalibrations = [
  ...profiles.flatMap(({ construction, state }) =>
    [state, longProviderState].map((required) => ({
      name: `missing ${required} in ${construction}`,
      law: lawName,
      history: { constructed: construction },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== required),
    })),
  ),
  ...([`caller`, `readiness`, `rows`] as const).map((wrong) => ({
    name: `quiescence retains the wrong ${wrong}`,
    law: lawName,
    history: {
      fixed: `a restart fulfills the demand admitted after its snapshot`,
    },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.map((entry) => {
        if (entry.checkpoint !== `quiescent public result`) return entry
        const value = entry.value as PublicResult
        return {
          ...entry,
          value: {
            ...value,
            ...(wrong === `caller` ? { caller: `pending` } : {}),
            ...(wrong === `readiness`
              ? { subscriptionStatus: `loadingSubset` }
              : {}),
            ...(wrong === `rows`
              ? { rows: value.rows.filter(({ id }) => id !== `b`) }
              : {}),
          },
        }
      }),
  })),
  {
    name: `an unresolved provider input cannot count as quiescence`,
    law: lawName,
    history: {
      fixed: `a restart fulfills the demand admitted after its snapshot`,
    },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.map((entry) =>
        entry.checkpoint === `host quiescence`
          ? {
              ...entry,
              value: {
                pendingTimers: 0,
                pendingProviderInputs: 1,
                nativeTaskDrained: true,
              },
            }
          : entry,
      ),
  },
]
