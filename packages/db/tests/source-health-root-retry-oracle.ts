/**
 * # A health listener can retry a failed root load
 *
 * ARCHITECTURE law 16 clears a root request error when a load started after
 * that failure succeeds. Applications may queue a window retry from the public
 * health notification. Retiring the failed acquisition before its older
 * continuations run cannot make the newer successful load count as older work.
 *
 * This receiver checks one ordered query after initial-query readiness. A
 * public health listener queues the retry with the host's queueMicrotask. It
 * checks health while that new acquisition is held and after its applied
 * success. It requires no reaction count or particular internal callback order.
 * The controlled adapter returns native held Promises; provider and framework
 * schedules, replay, and arbitrary Promise implementations remain outside it.
 */
import { fc } from '@fast-check/vitest'
import { createCollection } from '../src/collection/index.js'
import { createDeferred } from '../src/deferred.js'
import { createLiveQueryCollection } from '../src/query/live-query-collection.js'
import { pass, violation } from './oracle-property.js'
import { captureHostRejections } from './source-health-host-support.js'
import { flushPromises } from './utils.js'
import type { Observation } from './oracle-property.js'
import type { LoadSubsetOptions, SyncConfig } from '../src/types.js'

type Row = { id: number; tag: string }
type History = {
  width: 1 | 2 | 3
  base: number
  tag: string
  message: string
}
type Plan = History & { requiredState: string }
type WindowOutcome = `pending` | `fulfilled` | { rejected: string }
type HealthCut = {
  status: string
  requestError: { message: string; sameCause: boolean } | null
  sourceStatus: string
  sourceHealthy: boolean
  retry: WindowOutcome
  hostErrors: number
}
type Request = {
  phase: `failure` | `retry`
  options: LoadSubsetOptions
  held: ReturnType<typeof createDeferred<void>>
  outcome: `pending` | `reject` | `success`
}

const statement = `A root load started by a queued public health-listener retry after a failure clears that request error when it succeeds, even when the failed acquisition retires before its older continuations run.`
const reachLaw = `Each root-retry construction reaches an actual failed load and public health notice, then a new held acquisition from that listener's queued window retry, with the failed acquisition aborted before the retry settles.`
const widths = [1, 2, 3] as const
const state = ({ width }: Pick<History, `width`>) =>
  `health-listener retry holds new root acquisition at width ${width}`
const required = new WeakMap<History, string>()
const constructions = widths.flatMap((width) =>
  Array.from({ length: 5 }, (_, index) => ({
    name: `${state({ width })}/${index}`,
    enters: [state({ width })],
    build(sample: History): History {
      const history = { ...sample, width }
      required.set(history, state({ width }))
      return history
    },
  })),
)
const checkpoints = [
  `initial readiness`,
  `failure announced`,
  `retry held`,
  `retry rows applied`,
  `retry fulfilled`,
] as const

/**
 * Every history establishes an empty ready query, applies enough source rows
 * for its first window, then rejects one later window load. Its health listener
 * queues a second public window move. Width varies through one, two and three;
 * row IDs, payloads and failure messages remain generated in every construction.
 * Removing listener-driven reentry loses the failure-continuation interval.
 * A retry before any failure, or one resolved before its rows apply, is outside
 * this grammar. The older overlap owner separately judges loads already in
 * flight when a failure occurs.
 */
export const rootHealthListenerRetry = {
  law: {
    statement,
    authority: `Live-query ARCHITECTURE.md, normative laws 16 and 17; root loads started after a failure clear its request error on success, and every health change is publicly announced.`,
    limits: `One ascending unindexed ordered root over one ready on-demand source, widths one through three, one failed window acquisition followed by a public health-listener queueMicrotask retry. Applied source rows precede successful retry settlement. Checks query-local request-error cause and message, source health, ready status, retry receipt and passive Node host reports at named public cuts. No replay, real provider, framework timing, arbitrary Promise implementation, or internal reaction-count claim.`,
  },
  histories: {
    arbitrary: fc.record({
      width: fc.constantFrom(...widths),
      base: fc.integer({ min: 1, max: 100 }),
      tag: fc.string({ maxLength: 16 }),
      message: fc.string({ maxLength: 24 }),
    }),
    runs: 30,
    fixedSeeds: [2326],
    states: widths.map((width) => state({ width })),
    constructed: constructions,
  },
  resolve(history: History): Plan {
    return {
      ...history,
      requiredState: required.get(history) ?? state(history),
    }
  },
  model(plan: Plan): Record<(typeof checkpoints)[number], HealthCut> {
    // The model retains only the independently specified temporal relation:
    // failure precedes the new load's start. No production request counters or
    // watermark are modeled. A pending retry clears nothing; its success clears
    // the older request error and never changes the already-ready status.
    const healthy: HealthCut = {
      status: `ready`,
      requestError: null,
      sourceStatus: `ready`,
      sourceHealthy: true,
      retry: `pending`,
      hostErrors: 0,
    }
    const failed = {
      ...healthy,
      requestError: { message: plan.message, sameCause: true },
    }
    return {
      'initial readiness': healthy,
      'failure announced': failed,
      'retry held': failed,
      // Applied rows are not the retry's success: the error and the receipt
      // wait for the held adapter Promise (laws 16 and 17, atomic window).
      'retry rows applied': failed,
      'retry fulfilled': { ...healthy, retry: `fulfilled` },
    }
  },
  async driver(
    plan: Plan,
    observe: (checkpoint: string, value: unknown) => void,
  ): Promise<void> {
    let phase: `initial` | `failure` | `retry` = `initial`
    const requests: Array<Request> = []
    const sourceRun: {
      params?: Parameters<SyncConfig<Row, number>[`sync`]>[0]
    } = {}
    const source = createCollection<Row, number>({
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      autoIndex: `off`,
      gcTime: 0,
      sync: {
        sync(params) {
          sourceRun.params = params
          params.markReady()
          return {
            loadSubset(options) {
              if (phase === `initial`) return Promise.resolve()
              const held = createDeferred<void>()
              requests.push({ phase, options, held, outcome: `pending` })
              return held.promise
            },
          }
        },
      },
    })
    const query = createLiveQueryCollection((q) =>
      q
        .from({ row: source })
        .orderBy(({ row }) => row.id)
        .limit(plan.width),
    )
    const failure = new Error(plan.message)
    const listener = {
      armed: false,
      announcedFailure: false,
      invokedRetry: false,
    }
    let retry: WindowOutcome = `pending`
    const host = captureHostRejections()
    const cut = (): HealthCut => ({
      status: query.status,
      requestError: query.health.error
        ? {
            message: query.health.error.message,
            sameCause: query.health.error.cause === failure,
          }
        : null,
      sourceStatus: source.status,
      sourceHealthy: !source.health.hasErrors,
      retry,
      hostErrors: host.errors.length,
    })
    const stopHealth = query.on(`health:change`, () => {
      if (!listener.armed || query.health.error?.cause !== failure) return
      listener.armed = false
      listener.announcedFailure = true
      observe(`failure announced`, cut())
      queueMicrotask(() => {
        listener.invokedRetry = true
        phase = `retry`
        try {
          const result = query.utils.setWindow({
            offset: plan.width * 3,
            limit: plan.width,
          })
          if (result === true) retry = `fulfilled`
          else
            void result.then(
              () => {
                retry = `fulfilled`
              },
              (error: unknown) => {
                retry = {
                  rejected:
                    error instanceof Error ? error.message : typeof error,
                }
              },
            )
        } catch (error) {
          retry = {
            rejected: error instanceof Error ? error.message : typeof error,
          }
        }
      })
    })
    try {
      try {
        await query.preload()
      } catch (error) {
        observe(`initial readiness`, {
          failure: error instanceof Error ? error.message : typeof error,
        })
        return
      }
      const params = sourceRun.params
      if (!params)
        throw new Error(`The root-retry fixture has no source sync run`)
      params.begin()
      for (let offset = 0; offset < plan.width * 2; offset++)
        params.write({
          type: `insert`,
          value: { id: plan.base + offset, tag: plan.tag },
        })
      await params.commit()
      await flushPromises()
      observe(`initial readiness`, cut())
      phase = `failure`
      listener.armed = true
      try {
        const move = query.utils.setWindow({
          offset: plan.width,
          limit: plan.width,
        })
        if (move !== true) void move.catch(() => {})
      } catch (error) {
        observe(`retry held`, {
          admissionFailure:
            error instanceof Error ? error.message : typeof error,
        })
        return
      }
      await flushPromises()
      const failed = requests.filter(
        (request) => request.phase === `failure` && request.held.isPending(),
      )
      for (const request of failed) {
        request.outcome = `reject`
        request.held.reject(failure)
      }
      await flushPromises()
      const pendingRetry = requests.filter(
        (request) =>
          request.phase === `retry` &&
          request.held.isPending() &&
          request.options.signal?.aborted === false,
      )
      const reached =
        failed.length > 0 &&
        failed.every(
          (request) =>
            request.outcome === `reject` &&
            request.options.signal?.aborted === true,
        ) &&
        listener.announcedFailure &&
        listener.invokedRetry &&
        pendingRetry.length > 0
      observe(`retry held`, cut())
      // The retry applies a complete source answer before its adapter Promise
      // fulfills. Existing rows are updated rather than inserted twice.
      params.begin()
      for (let offset = 0; offset < plan.width * 2; offset++)
        params.write({
          type: `update`,
          value: { id: plan.base + offset, tag: `${plan.tag}:retry` },
        })
      await params.commit()
      await flushPromises()
      observe(`retry rows applied`, cut())
      for (const request of pendingRetry) {
        request.outcome = `success`
        request.held.resolve()
      }
      await flushPromises()
      if (
        reached &&
        pendingRetry.every((request) => request.outcome === `success`)
      )
        observe(`reach`, state(plan))
      observe(`retry fulfilled`, cut())
    } finally {
      host.restore()
      stopHealth()
      listener.armed = false
      for (const request of requests) request.held.resolve()
      await query.cleanup()
      await source.cleanup()
    }
  },
  check(
    plan: Plan,
    trace: ReadonlyArray<Observation>,
    expected: Record<(typeof checkpoints)[number], HealthCut>,
  ) {
    for (const checkpoint of checkpoints) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(expected[checkpoint]))
        return violation(
          checkpoint,
          `The listener-started retry's health or receipt disagrees with the failure-before-start law.`,
          statement,
          { actual, expected: expected[checkpoint] },
        )
    }
    if (
      !trace.some(
        (entry) =>
          entry.checkpoint === `reach` && entry.value === plan.requiredState,
      )
    )
      return violation(
        `root retry reach`,
        `The failed acquisition, public notification, queued new acquisition, and abort-before-success boundary were not all reached.`,
        reachLaw,
      )
    return pass
  },
  calibrations: [
    ...constructions.map(({ name }) => ({
      name: `${name}: missing actual retry reach`,
      law: reachLaw,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
    ...widths.flatMap((width) =>
      ([`retry held`, `retry fulfilled`] as const).map((checkpoint) => ({
        name: `${state({ width })}: wrong request error at ${checkpoint}`,
        law: statement,
        history: { constructed: `${state({ width })}/0` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) =>
            entry.checkpoint === checkpoint
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as HealthCut),
                    requestError:
                      checkpoint === `retry held`
                        ? null
                        : { message: `stale failure`, sameCause: true },
                  },
                }
              : entry,
          ),
      })),
    ),
  ],
}
