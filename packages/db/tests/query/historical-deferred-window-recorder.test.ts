// Receiving-recorder controls. Product expectations stay in the replay owner.
// These tests check native error identity, failure transport and finite cleanup.
import { aroundEach, describe, expect, it } from 'vitest'
import { createCollection } from '../../src/collection/index.js'
import { recordedAssertionJudgment } from '../oracle-assertion-adapter.js'
import {
  driveCurrentDeferredWindow,
  installOrderedReplayDriver,
} from './load-subset-replay-refinement-oracle.js'
import {
  createReplayDriverObservation,
  observeAllSnapshotResults,
} from './replay-driver-observation.js'
import type {
  LoadSubsetOptions,
  LoadSubsetRequestResult,
} from '../../src/types.js'
import type { Observation } from '../oracle-config.js'
import type { CurrentDeferredWindowHistory } from './load-subset-replay-refinement-oracle.js'

const observerScope = createReplayDriverObservation(aroundEach)
installOrderedReplayDriver(observerScope)
const history: CurrentDeferredWindowHistory = {
  direction: `asc`,
  offset: 1,
  limit: 2,
}
const errorsIn = (value: unknown, seen = new Set<unknown>()): Set<unknown> => {
  if (seen.has(value)) return seen
  seen.add(value)
  if (value instanceof Error) errorsIn(value.cause, seen)
  if (value instanceof AggregateError)
    for (const error of value.errors) errorsIn(error, seen)
  return seen
}

describe(`historical deferred window receiver apparatus`, () => {
  it(`keeps the existing shared native judgment with and without the optional receiver`, async () => {
    for (const direction of [`asc`, `desc`] as const) {
      const oldPlan = { history: { ...history, direction } }
      const newPlan = { history: { ...history, direction } }
      const oldTrace: Array<Observation> = []
      const newTrace: Array<Observation> = []
      await driveCurrentDeferredWindow(
        oldPlan,
        (checkpoint, value) => oldTrace.push({ checkpoint, value }),
        { withoutReceiver: true },
      )
      await driveCurrentDeferredWindow(newPlan, (checkpoint, value) =>
        newTrace.push({ checkpoint, value }),
      )
      expect(recordedAssertionJudgment(oldPlan, oldTrace).kind).toBe(`pass`)
      expect(recordedAssertionJudgment(newPlan, newTrace).kind).toBe(`pass`)
      expect(
        oldTrace.some(
          ({ checkpoint }) =>
            checkpoint === `current deferred native completions`,
        ),
      ).toBe(false)
      expect(
        newTrace.some(
          ({ checkpoint }) =>
            checkpoint === `current deferred native completions`,
        ),
      ).toBe(true)
    }
  })

  it(`retains a nonsettling public obligation while joining actual native cleanup`, async () => {
    const plan = { history }
    const trace: Array<Observation> = []
    let nativeSubscribe: unknown
    let restoredSubscribe: unknown
    await driveCurrentDeferredWindow(
      plan,
      (checkpoint, value) => trace.push({ checkpoint, value }),
      {
        pendingPublicAnswer: true,
        capture: (kind, value) => {
          if (kind === `native source subscribe before observer`)
            nativeSubscribe = value
          if (kind === `native source subscribe after cleanup`)
            restoredSubscribe = value
        },
      },
    )
    expect(nativeSubscribe).toBeTypeOf(`function`)
    expect(restoredSubscribe).toBe(nativeSubscribe)
    expect(recordedAssertionJudgment(plan, trace)).toMatchObject({
      kind: `violation`,
      law: `replay.current-deferred-window`,
      checkpoint: `window continuation: resumed move settles`,
    })
    expect(
      trace.find(
        ({ checkpoint }) => checkpoint === `current deferred window cleanup`,
      )?.value,
    ).toMatchObject({
      pendingFailedOperation: true,
      liveStatus: `cleaned-up`,
      sourceStatus: `cleaned-up`,
      activeAcquisitions: 0,
      remainingHeld: 0,
    })
  })

  it(`keeps native cleanup-before-resume rejection distinct from target settlement failure`, async () => {
    const plan = { history }
    const trace: Array<Observation> = []
    let replay: unknown
    let operation: unknown
    const failure = await driveCurrentDeferredWindow(
      plan,
      (checkpoint, value) => trace.push({ checkpoint, value }),
      {
        cleanupBeforeReplaySettles: true,
        capture: (kind, value) => {
          if (kind === `original replay completion`) replay = value
          if (kind === `native public window answer`) operation = value
        },
      },
    ).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).name).toBe(`AbortError`)
    expect(replay).toBeInstanceOf(Promise)
    expect(operation).toBeInstanceOf(Promise)
    const outcomes = await Promise.allSettled([
      replay as Promise<void>,
      operation as Promise<void>,
    ])
    for (const outcome of outcomes) {
      expect(outcome.status).toBe(`rejected`)
      if (outcome.status === `rejected`) expect(outcome.reason).toBe(failure)
    }
    expect(
      trace.some(
        ({ checkpoint }) =>
          checkpoint === `current deferred native completions`,
      ),
    ).toBe(false)
  })

  it(`rejects missing original replay fulfillment as setup evidence rather than a product verdict`, async () => {
    const plan = { history }
    const trace: Array<Observation> = []
    const failure = await driveCurrentDeferredWindow(
      plan,
      (checkpoint, value) => trace.push({ checkpoint, value }),
      { omitReplayObservation: true },
    ).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toBe(
      `Current receiver has incomplete native replay/result/application evidence`,
    )
    expect(
      trace.some(
        ({ checkpoint }) =>
          checkpoint === `current deferred native completions`,
      ),
    ).toBe(false)
  })

  it(`does not launder a same-named genuine source error into the authored comparison`, async () => {
    const production = Object.assign(
      new Error(`window continuation: resumed move settles`),
      { name: `AssertionError` },
    )
    const plan = { history }
    const trace: Array<Observation> = []
    const injected: Array<unknown> = []
    const failure = await driveCurrentDeferredWindow(
      plan,
      (checkpoint, value) => trace.push({ checkpoint, value }),
      {
        sourceLoadError: production,
        capture: (kind, value) => {
          if (kind === `native source load fault`) injected.push(value)
        },
      },
    ).catch((error: unknown) => error)
    expect(injected.length).toBeGreaterThan(0)
    expect(injected.every((error) => error === production)).toBe(true)
    expect(failure).toBe(production)
    expect(
      trace.some(
        ({ checkpoint }) => checkpoint === `current deferred window cleanup`,
      ),
    ).toBe(false)
  })

  it(`does not convert a same-named genuine cleanup error into a product verdict`, async () => {
    const cleanup = Object.assign(
      new Error(`window continuation: resumed move settles`),
      { name: `AssertionError` },
    )
    const plan = { history }
    const trace: Array<Observation> = []
    let primary: unknown
    const failure = await driveCurrentDeferredWindow(
      plan,
      (checkpoint, value) => trace.push({ checkpoint, value }),
      {
        sourceCleanupError: cleanup,
        capture: (kind, value) => {
          if (kind === `primary window comparison`) primary = value
        },
      },
    ).catch((error: unknown) => error)
    expect(errorsIn(failure).has(cleanup)).toBe(true)
    expect(primary).toBeUndefined()
    expect(
      trace.some(
        ({ checkpoint }) => checkpoint === `independent assertion judgment`,
      ),
    ).toBe(false)
  })

  it(`preserves the exact primary and same-named genuine source cleanup error`, async () => {
    const cleanup = Object.assign(
      new Error(`window continuation: resumed move settles`),
      { name: `AssertionError` },
    )
    const plan = { history }
    const trace: Array<Observation> = []
    let primary: unknown
    const failure = await driveCurrentDeferredWindow(
      plan,
      (checkpoint, value) => trace.push({ checkpoint, value }),
      {
        pendingPublicAnswer: true,
        sourceCleanupError: cleanup,
        capture: (kind, value) => {
          if (kind === `primary window comparison`) primary = value
        },
      },
    ).catch((error: unknown) => error)
    expect(primary).toBeInstanceOf(Error)
    expect(failure).toBeInstanceOf(AggregateError)
    expect((failure as AggregateError).cause).toBe(primary)
    expect(errorsIn(failure).has(primary)).toBe(true)
    expect(errorsIn(failure).has(cleanup)).toBe(true)
  })

  it(`preserves unfiltered unordered native callbacks and their receivers`, async () => {
    const drive = async (enabled: boolean, initial: boolean) => {
      const requests: Array<LoadSubsetOptions> = []
      const observed: Array<{
        result: LoadSubsetRequestResult
        options: LoadSubsetOptions
        release?: unknown
      }> = []
      const forwarded: Array<{
        result: LoadSubsetRequestResult
        options: LoadSubsetOptions
        release?: unknown
        receiver: string
      }> = []
      const collection = createCollection<{ id: number }, number>({
        getKey: (row) => row.id,
        syncMode: `on-demand`,
        sync: {
          sync: ({ markReady }) => {
            markReady()
            return {
              loadSubset: (options) => {
                requests.push(options)
                return true
              },
            }
          },
        },
      })
      const nativeSubscribe = collection.subscribeChanges
      const run = observerScope.wrap((scope) => {
        scope.defer(() => collection.cleanup())
        if (enabled)
          observeAllSnapshotResults(
            scope,
            collection,
            (result, options, release) =>
              observed.push({ result, options, release }),
            (method) => {
              throw new Error(`Unexpected unobserved ${method}`)
            },
          )
        const options = {
          includeInitialState: initial,
          onLoadSubsetResult: function (
            this: unknown,
            result: LoadSubsetRequestResult,
            acquisition: LoadSubsetOptions,
          ) {
            forwarded.push({
              result,
              options: acquisition,
              receiver:
                this === options
                  ? `options`
                  : this === undefined
                    ? `undefined`
                    : `other`,
            })
          },
        }
        const subscription = collection.subscribeChanges(() => {}, options)
        scope.defer(() => subscription.unsubscribe())
        if (!initial) {
          const request = {
            onLoadSubsetResult: function (
              this: unknown,
              result: LoadSubsetRequestResult,
              acquisition: LoadSubsetOptions,
              release: unknown,
            ) {
              forwarded.push({
                result,
                options: acquisition,
                release,
                receiver:
                  this === request
                    ? `options`
                    : this === undefined
                      ? `undefined`
                      : `other`,
              })
            },
          }
          subscription.requestSnapshot(request)
        }
      })
      await run()
      expect(collection.subscribeChanges).toBe(nativeSubscribe)
      return { requests, observed, forwarded }
    }
    for (const initial of [true, false]) {
      const native = await drive(false, initial)
      const received = await drive(true, initial)
      expect(native.forwarded.length).toBeGreaterThan(0)
      expect(received.requests).toHaveLength(native.requests.length)
      expect(received.observed).toHaveLength(native.forwarded.length)
      expect(received.forwarded.map(({ receiver }) => receiver)).toEqual(
        native.forwarded.map(({ receiver }) => receiver),
      )
      for (const [index, fact] of received.observed.entries()) {
        expect(fact.options.orderBy).toBeUndefined()
        expect(fact.options.where).toBeUndefined()
        expect(received.forwarded[index]?.result).toBe(fact.result)
        expect(received.forwarded[index]?.options).toBe(fact.options)
        expect(received.forwarded[index]?.release).toBe(fact.release)
      }
    }
  })
})
