// This recorder observes the public snapshot seam during one isolated eager
// window history. A core snapshot request is distinct from an adapter call:
// eager sync can answer the former without invoking the adapter's loader.
// It reads no loader, subscription ownership or sent-row state.
import { vi } from 'vitest'
import { CollectionSubscription } from '../../src/collection/subscription.js'

type SnapshotOptions = NonNullable<
  Parameters<CollectionSubscription[`requestSnapshot`]>[0]
>
type LimitedSnapshotOptions = Parameters<
  CollectionSubscription[`requestLimitedSnapshot`]
>[0]
type ResultObserver = NonNullable<SnapshotOptions[`onLoadSubsetResult`]>
export type CoreSnapshotPhase = `startup` | `move` | `cleanup`
export type CoreSnapshotEntry = {
  sequence: number
  subscriptionId: number
  method: `snapshot` | `limited`
  phase: CoreSnapshotPhase
  argumentForm: `omitted` | `undefined` | `null` | `object`
  hasObserver: boolean
  limit: number | null
  offset: number | null
  orderTerms: number
}
export type CoreSnapshotResult = {
  entrySequence: number
  phase: CoreSnapshotPhase
  resultKind: `true` | `promise` | `other`
  resultId: number | null
  optionsId: number
  releaseId: number
  limit: number | null
  offset: number | null
  orderTerms: number
}
export type CoreSnapshotTrace = {
  entries: ReadonlyArray<CoreSnapshotEntry>
  results: ReadonlyArray<CoreSnapshotResult>
}

export function recordEagerWindowSnapshots(): {
  setPhase: (phase: CoreSnapshotPhase) => void
  snapshot: () => CoreSnapshotTrace
  restore: () => void
} {
  let phase: CoreSnapshotPhase = `startup`
  const entries: Array<CoreSnapshotEntry> = []
  const results: Array<CoreSnapshotResult> = []
  const identities = new WeakMap<object, number>()
  let nextIdentity = 0
  const identity = (value: object): number => {
    let id = identities.get(value)
    if (id === undefined) {
      id = ++nextIdentity
      identities.set(value, id)
    }
    return id
  }
  const enter = (
    subscription: CollectionSubscription,
    method: CoreSnapshotEntry[`method`],
    args: ReadonlyArray<unknown>,
    options: SnapshotOptions | LimitedSnapshotOptions | undefined,
    observer: ResultObserver | undefined,
  ): number => {
    const sequence = entries.length + 1
    entries.push({
      sequence,
      subscriptionId: identity(subscription),
      method,
      phase,
      argumentForm:
        args.length === 0
          ? `omitted`
          : args[0] === undefined
            ? `undefined`
            : args[0] === null
              ? `null`
              : `object`,
      hasObserver: typeof observer === `function`,
      limit: options?.limit ?? null,
      offset:
        options && `offset` in options && typeof options.offset === `number`
          ? options.offset
          : null,
      orderTerms: options?.orderBy?.length ?? 0,
    })
    return sequence
  }
  const instrument = <
    TOptions extends SnapshotOptions | LimitedSnapshotOptions,
  >(
    options: TOptions,
    observer: ResultObserver,
    entrySequence: number,
  ): TOptions => {
    // Only the observer changes. Stable request data and its payload references
    // remain intact. In particular, an absent options argument never gets here.
    const forwarded = { ...options }
    forwarded.onLoadSubsetResult = function (
      this: unknown,
      result,
      requestOptions,
      release,
    ) {
      results.push({
        entrySequence,
        phase,
        resultKind:
          result === true
            ? `true`
            : result instanceof Promise
              ? `promise`
              : `other`,
        resultId: result instanceof Promise ? identity(result) : null,
        optionsId: identity(requestOptions),
        releaseId: identity(release),
        limit: requestOptions.limit ?? null,
        offset: requestOptions.offset ?? null,
        orderTerms: requestOptions.orderBy?.length ?? 0,
      })
      // requestSnapshot calls through its options object; the limited method
      // calls a detached observer. Do not expose our synthetic options copy as
      // the receiver when the original call would have exposed caller options.
      return observer.apply(this === forwarded ? options : this, [
        result,
        requestOptions,
        release,
      ])
    }
    return forwarded
  }

  const prototype = CollectionSubscription.prototype
  const originalSnapshot = prototype.requestSnapshot
  const originalLimited = prototype.requestLimitedSnapshot
  const snapshotSpy = vi.spyOn(prototype, `requestSnapshot`)
  const limitedSpy = vi.spyOn(prototype, `requestLimitedSnapshot`)
  snapshotSpy.mockImplementation(function (
    this: CollectionSubscription,
    ...args
  ) {
    const options = args[0]
    const observer = options?.onLoadSubsetResult
    const sequence = enter(this, `snapshot`, args, options, observer)
    if (!options || !observer) {
      // Omitted, explicit undefined, null and observer-free objects retain the
      // exact original argument form and count. An absent argument establishes
      // complete initial delivery in requestSnapshot; {} does not.
      return originalSnapshot.apply(this, args)
    }
    const forwardedArgs: Parameters<typeof originalSnapshot> = [...args]
    forwardedArgs[0] = instrument(options, observer, sequence)
    return originalSnapshot.apply(this, forwardedArgs)
  })
  limitedSpy.mockImplementation(function (
    this: CollectionSubscription,
    ...args
  ) {
    const options = args[0]
    const observer = options.onLoadSubsetResult
    const sequence = enter(this, `limited`, args, options, observer)
    if (!observer) return originalLimited.apply(this, args)
    const forwardedArgs: Parameters<typeof originalLimited> = [...args]
    forwardedArgs[0] = instrument(options, observer, sequence)
    return originalLimited.apply(this, forwardedArgs)
  })
  return {
    setPhase: (nextPhase) => {
      phase = nextPhase
    },
    snapshot: () => ({
      entries: entries.map((entry) => ({ ...entry })),
      results: results.map((result) => ({ ...result })),
    }),
    restore: () => {
      snapshotSpy.mockRestore()
      limitedSpy.mockRestore()
    },
  }
}
