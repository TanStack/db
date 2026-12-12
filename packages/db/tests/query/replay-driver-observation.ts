// Test-only recording support. A scope belongs to one driver invocation, not
// one Collection sync run. The test registry retires finished histories and
// owns interrupted cleanup independently of a still-pending driver body.
import { AsyncLocalStorage } from 'node:async_hooks'
import { withOracleCleanup } from '../oracle-cleanup.js'
import type { aroundEach as AroundEach } from 'vitest'
import type { Collection } from '../../src/collection/index.js'
import type { CollectionSubscription } from '../../src/collection/subscription.js'
import type {
  LoadSubsetOptions,
  LoadSubsetRequestResult,
} from '../../src/types.js'

export type WindowAnswer =
  | { kind: `true` }
  | { kind: `promise`; operation: Promise<void> }
  | { kind: `invalid`; value: unknown; protocolError?: unknown }

export type CapturedError =
  { kind: `absent` } | { kind: `error`; error: unknown }

export function observeFirstError(
  prior: CapturedError,
  error: unknown,
): CapturedError {
  return prior.kind === `error` ? prior : { kind: `error`, error }
}

// A throw of undefined differs from a call returning undefined. Keep the
// literal API channel before admitting any protocol on a returned value.
export function observeWindowCall(
  call: () => unknown,
): { kind: `returned`; value: unknown } | { kind: `threw`; error: unknown } {
  let value: unknown
  try {
    value = call()
  } catch (error) {
    return { kind: `threw`, error }
  }
  return { kind: `returned`, value }
}

// Admit an unknown public answer before using its Promise protocol. A bad
// then getter is an invalid returned object, not a synchronous API throw.
export function observeWindowAnswer(value: unknown): WindowAnswer {
  if (value === true) return { kind: `true` }
  if (
    value !== null &&
    (typeof value === `object` || typeof value === `function`)
  ) {
    try {
      if (`then` in value && typeof value.then === `function`)
        return {
          kind: `promise`,
          operation: Promise.resolve(value as PromiseLike<void>),
        }
    } catch (protocolError) {
      return { kind: `invalid`, value, protocolError }
    }
  }
  return { kind: `invalid`, value }
}

export class ReplayDriverScope {
  private readonly disposers = new Set<() => void>()
  private readonly cleanups: Array<() => unknown> = []
  private detached = false
  private closed = false
  private cleanup: Promise<void> | undefined
  onError: (error: unknown) => void = (error) => {
    throw error
  }
  onTeardownError: (error: unknown) => void = (error) => {
    throw error
  }

  constructor(private readonly retired: () => void) {}

  get active(): boolean {
    return !this.closed
  }

  defer(cleanup: () => unknown): void {
    this.cleanups.unshift(cleanup)
  }

  replace<T extends object, K extends keyof T>(
    target: T,
    key: K,
    replacement: T[K],
  ): void {
    const prior = Object.getOwnPropertyDescriptor(target, key)
    Object.defineProperty(target, key, {
      configurable: true,
      writable: true,
      value: replacement,
    })
    this.disposers.add(() => {
      // An orphan's finally must never restore over another scope's hook.
      if (Object.getOwnPropertyDescriptor(target, key)?.value !== replacement)
        return
      if (prior) Object.defineProperty(target, key, prior)
      else Reflect.deleteProperty(target, key)
    })
  }

  detach(): void {
    if (this.detached) return
    this.detached = true
    const failures: Array<unknown> = []
    for (const dispose of this.disposers) {
      try {
        dispose()
      } catch (error) {
        failures.push(error)
      }
    }
    this.disposers.clear()
    if (failures.length)
      throw new AggregateError(failures, `Replay hooks failed`)
  }

  finish(): void {
    // The authored final comparison has run. Switch the sink synchronously,
    // before returning a Promise lets completion microtasks run.
    this.onError = this.onTeardownError
    this.detach()
  }

  dispose(): void {
    this.closed = true
    try {
      this.finish()
    } finally {
      void this.cleanupCompletion()
    }
  }

  cleanupCompletion(): Promise<void> {
    if (this.cleanup) return this.cleanup
    let complete!: () => void
    let fail!: (error: unknown) => void
    this.cleanup = new Promise<void>((resolve, reject) => {
      complete = resolve
      fail = reject
    })
    // Abort may start cleanup before its body can await it. The test hook also
    // owns this same result; observing it here does not discard its rejection.
    void this.cleanup.catch(() => undefined)
    const pending = this.cleanups.splice(0).map((cleanup) => {
      try {
        return Promise.resolve(cleanup())
      } catch (error) {
        return Promise.reject(error)
      }
    })
    // Start every release in its registered dependency order before waiting.
    // A pending move drain or adapter must not prevent later native releases
    // from starting. Collection cleanup invalidates its dependents synchronously.
    void Promise.allSettled(pending).then((results) => {
      const failures = results.flatMap((result) =>
        result.status === `rejected` ? [result.reason as unknown] : [],
      )
      if (failures.length === 0) complete()
      else if (failures.length === 1) fail(failures[0])
      else
        fail(
          new AggregateError(failures, `Replay cleanup failed`, {
            cause: failures[0],
          }),
        )
    })
    return this.cleanup
  }

  async check<T>(body: () => T | Promise<T>): Promise<T> {
    try {
      return await withOracleCleanup(body, [
        () => this.finish(),
        // Setup can register more native resources before it fails.
        () => this.cleanupCompletion(),
      ])
    } finally {
      try {
        this.dispose()
      } finally {
        this.retired()
      }
    }
  }
}

// Install one wrapper and one abort disposer per actual Vitest test. Native
// async context routes late A work to A even while another history B is active.
// No per-history global replacement or test-finished closure is retained.
export function createReplayDriverObservation(aroundEach: typeof AroundEach) {
  const histories = new AsyncLocalStorage<ReplayDriverScope>()
  const tests = new AsyncLocalStorage<Set<ReplayDriverScope>>()
  aroundEach(async (runTest, context) => {
    const scopes = new Set<ReplayDriverScope>()
    const nativeQueueMicrotask = globalThis.queueMicrotask
    const queueMicrotask: typeof globalThis.queueMicrotask = (callback) => {
      const scope = histories.getStore()
      nativeQueueMicrotask.call(globalThis, () => {
        try {
          callback()
        } catch (error) {
          // Unknown errors from a disposed history must still reach Vitest.
          if (scope?.active) scope.onError(error)
          else throw error
        }
      })
    }
    const unhandled = (error: unknown) => {
      const scope = histories.getStore()
      if (scope?.active) scope.onError(error)
      // This listener never suppresses Vitest's own rejection listener.
    }
    const restoreGlobals = () => {
      context.signal.removeEventListener(`abort`, dispose)
      process.off(`unhandledRejection`, unhandled)
      if (globalThis.queueMicrotask === queueMicrotask)
        globalThis.queueMicrotask = nativeQueueMicrotask
    }
    const dispose = () => {
      const failures: Array<unknown> = []
      try {
        for (const scope of scopes) {
          try {
            scope.dispose()
          } catch (error) {
            failures.push(error)
          }
        }
      } finally {
        // A gated adapter or body must not keep shared hooks installed.
        restoreGlobals()
      }
      if (failures.length)
        throw new AggregateError(failures, `Replay test hooks failed`)
    }
    globalThis.queueMicrotask = queueMicrotask
    process.on(`unhandledRejection`, unhandled)
    context.signal.addEventListener(`abort`, dispose, { once: true })
    await withOracleCleanup(
      () => tests.run(scopes, runTest),
      [
        dispose,
        () =>
          withOracleCleanup(
            () => undefined,
            [...scopes].map((scope) => () => scope.cleanupCompletion()),
          ),
      ],
    )
  })
  return {
    wrap<Args extends Array<unknown>, Result>(
      body: (
        scope: ReplayDriverScope,
        ...args: Args
      ) => Result | Promise<Result>,
    ): (...args: Args) => Promise<Result> {
      return (...args) => {
        const scopes = tests.getStore()
        if (!scopes) throw new Error(`Replay driver ran outside its test scope`)
        const scope = new ReplayDriverScope(() => scopes.delete(scope))
        scopes.add(scope)
        return histories.run(scope, () =>
          scope.check(() => body(scope, ...args)),
        )
      }
    },
  }
}

// Intercept only this driver's Collection instances. Initial snapshots can
// run before subscribeChanges returns, so their receipt callback is wrapped at
// that boundary too; later snapshots use an own method on that subscription.
export function observeSnapshotRequests<
  T extends object,
  K extends string | number,
>(
  scope: ReplayDriverScope,
  collection: Collection<T, K>,
  received: (
    result: LoadSubsetRequestResult,
    options: LoadSubsetOptions,
  ) => void,
  rejected: (error: unknown) => void,
): void {
  const subscriptions = new WeakSet<CollectionSubscription>()
  const receipts = new WeakSet<LoadSubsetOptions>()
  const receipt = (
    result: LoadSubsetRequestResult,
    acquisition: LoadSubsetOptions,
  ) => {
    if (
      acquisition.where === undefined ||
      acquisition.orderBy !== undefined ||
      receipts.has(acquisition)
    )
      return
    receipts.add(acquisition)
    received(result, acquisition)
    if (result !== true) void result.catch(rejected)
  }
  const subscribeChanges = collection.subscribeChanges
  scope.replace(
    collection,
    `subscribeChanges`,
    function (this: typeof collection, callback, options) {
      const subscription = subscribeChanges.call(this, callback, {
        ...options,
        onLoadSubsetResult: (...args) => {
          receipt(args[0], args[1])
          options?.onLoadSubsetResult?.(...args)
        },
      })
      if (subscriptions.has(subscription)) return subscription
      subscriptions.add(subscription)
      const requestSnapshot = subscription.requestSnapshot
      scope.replace(
        subscription,
        `requestSnapshot`,
        function (this: CollectionSubscription, opts) {
          if (opts?.where === undefined || opts.orderBy !== undefined)
            return requestSnapshot.call(this, opts)
          try {
            return requestSnapshot.call(this, {
              ...opts,
              onLoadSubsetResult: (result, acquisition, release) => {
                receipt(result, acquisition)
                opts.onLoadSubsetResult?.(result, acquisition, release)
              },
            })
          } catch (error) {
            rejected(error)
            throw error
          }
        },
      )
      return subscription
    },
  )
}

// Observe the exact ordered result before forwarding it to its existing
// consumer. A receiving history may then register a source transition on the
// same Promise, before that consumer registers its own reaction. The observer
// never replaces the result or acquisition options. Initial subscription
// notifications retain their two-argument API; per-request observers also
// forward their native release callback. The default snapshot observer above
// keeps its existing keyed-only behavior.
export function observeOrderedSnapshotResults<
  T extends object,
  K extends string | number,
>(
  scope: ReplayDriverScope,
  collection: Collection<T, K>,
  received: (
    result: LoadSubsetRequestResult,
    acquisition: LoadSubsetOptions,
  ) => void,
): void {
  const subscriptions = new WeakSet<CollectionSubscription>()
  const receipts = new WeakSet<LoadSubsetOptions>()
  const receipt = (
    result: LoadSubsetRequestResult,
    acquisition: LoadSubsetOptions,
  ) => {
    if (acquisition.orderBy === undefined || receipts.has(acquisition)) return
    receipts.add(acquisition)
    received(result, acquisition)
  }
  const subscribeChanges = collection.subscribeChanges
  scope.replace(
    collection,
    `subscribeChanges`,
    function (this: typeof collection, callback, options) {
      const subscription = subscribeChanges.call(this, callback, {
        ...options,
        onLoadSubsetResult: (result, acquisition) => {
          receipt(result, acquisition)
          options?.onLoadSubsetResult?.(result, acquisition)
        },
      })
      if (subscriptions.has(subscription)) return subscription
      subscriptions.add(subscription)
      const requestSnapshot = subscription.requestSnapshot
      scope.replace(
        subscription,
        `requestSnapshot`,
        function (this: CollectionSubscription, requestOptions) {
          if (requestOptions?.orderBy === undefined)
            return requestSnapshot.call(this, requestOptions)
          return requestSnapshot.call(this, {
            ...requestOptions,
            onLoadSubsetResult: (result, acquisition, release) => {
              receipt(result, acquisition)
              requestOptions.onLoadSubsetResult?.(result, acquisition, release)
            },
          })
        },
      )
      const requestLimitedSnapshot = subscription.requestLimitedSnapshot
      scope.replace(
        subscription,
        `requestLimitedSnapshot`,
        function (this: CollectionSubscription, requestOptions) {
          return requestLimitedSnapshot.call(this, {
            ...requestOptions,
            onLoadSubsetResult: (result, acquisition, release) => {
              receipt(result, acquisition)
              requestOptions.onLoadSubsetResult?.(result, acquisition, release)
            },
          })
        },
      )
      return subscription
    },
  )
}

// Optional current-window receiver only. The existing keyed and ordered
// observers keep their original paths. This observer records every result
// shape without changing a native result or the consumer's callback receiver.
export function observeAllSnapshotResults<
  T extends object,
  K extends string | number,
>(
  scope: ReplayDriverScope,
  collection: Collection<T, K>,
  received: (
    result: LoadSubsetRequestResult,
    options: LoadSubsetOptions,
    release?: unknown,
  ) => void,
  unobserved: (method: string) => void,
): void {
  type SnapshotOptions = NonNullable<
    Parameters<CollectionSubscription[`requestSnapshot`]>[0]
  >
  type LimitedOptions = Parameters<
    CollectionSubscription[`requestLimitedSnapshot`]
  >[0]
  const instrument = <TOptions extends SnapshotOptions | LimitedOptions>(
    options: TOptions,
  ): TOptions => {
    const previous = options.onLoadSubsetResult
    const forwarded = { ...options }
    forwarded.onLoadSubsetResult = function (
      this: unknown,
      result,
      acquisition,
      release,
    ) {
      received(result, acquisition, release)
      return previous?.apply(this === forwarded ? options : this, [
        result,
        acquisition,
        release,
      ])
    }
    return forwarded
  }
  const subscribe = collection.subscribeChanges
  scope.replace(
    collection,
    `subscribeChanges`,
    function (this: typeof collection, ...subscribeArgs) {
      const options = subscribeArgs[1]
      if (options === undefined) {
        unobserved(`subscribeChanges without options`)
        return subscribe.apply(this, subscribeArgs)
      }
      const previous = options.onLoadSubsetResult
      const forwarded = {
        ...options,
        onLoadSubsetResult: function (
          this: unknown,
          result: LoadSubsetRequestResult,
          acquisition: LoadSubsetOptions,
        ) {
          received(result, acquisition)
          return previous?.call(
            this === forwarded ? options : this,
            result,
            acquisition,
          )
        },
      }
      const forwardedSubscribeArgs: Parameters<typeof subscribe> = [
        ...subscribeArgs,
      ]
      forwardedSubscribeArgs[1] = forwarded
      const subscription = subscribe.apply(this, forwardedSubscribeArgs)
      const snapshot = subscription.requestSnapshot
      scope.replace(
        subscription,
        `requestSnapshot`,
        function (this: CollectionSubscription, ...args) {
          const request = args[0]
          if (!request) {
            unobserved(`requestSnapshot without options`)
            return snapshot.apply(this, args)
          }
          const forwardedArgs: Parameters<typeof snapshot> = [...args]
          forwardedArgs[0] = instrument(request)
          return snapshot.apply(this, forwardedArgs)
        },
      )
      const limited = subscription.requestLimitedSnapshot
      scope.replace(
        subscription,
        `requestLimitedSnapshot`,
        function (this: CollectionSubscription, ...args) {
          const forwardedArgs: Parameters<typeof limited> = [...args]
          forwardedArgs[0] = instrument(args[0])
          return limited.apply(this, forwardedArgs)
        },
      )
      return subscription
    },
  )
}
