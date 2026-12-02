import { QueryClient, QueryObserver, hashKey } from '@tanstack/query-core'
import { IR, devBuild } from '@tanstack/db'
import { createQueryExtensions } from '../src/query-extensions.js'
import type { LoadSubsetOptions } from '@tanstack/db'
import type { QueryExtensionsContext } from '../src/query-extensions.js'

export type ObserverFaultHistory = {
  observer: 'present' | 'missing'
  mode: 'development' | 'production' | 'absent'
}

export type FaultCut = {
  outcome: 'fulfilled' | 'rejected' | 'threw'
  error?: string
  diagnostic?: string
  mode?: string
  established: number
}

/** The only injected fault removes the observer after an ordinary dependent
 * acquired it. The adapter collaborator records effects that establish
 * acquisition. Its fixture has no expectation about classifier order.
 */
export async function driveObserverFault(
  history: ObserverFaultHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const baseKey = ['observer-fault']
  const fullHash = hashKey(baseKey)
  const client = new QueryClient()
  const observer = new QueryObserver<Array<never>>(client, {
    queryKey: baseKey,
    initialData: [],
    staleTime: Infinity,
    gcTime: Infinity,
  })
  const observers = new Map([[fullHash, observer]])
  let established = 0
  const establish = () => {
    established++
    return true as const
  }
  const extension = createQueryExtensions({
    fullSourceHash: fullHash,
    baseKey,
    observers,
    queryRefCounts: new Map([[fullHash, 1]]),
    collection: { deferDataRefresh: undefined },
    hooks: { genKey: () => [...baseKey, 'exact'] },
    newObserver: establish,
    getResultApplicationSettlement: establish,
    getQuery: () => observer.getCurrentQuery(),
    parseRetention: () => undefined,
    recordRetention: () => {},
    validateQueryKeyPrefix: () => {},
    needsFreshResult: () => false,
    hasAppliedFullSource: () => true,
    devBuild,
  } as unknown as QueryExtensionsContext)
  const options: LoadSubsetOptions = {
    where: new IR.Func('eq', [new IR.PropRef(['group']), new IR.Value('a')]),
  }

  const kindOfError = (error: unknown) =>
    error instanceof ReferenceError
      ? 'unbound reference'
      : error instanceof Error
        ? 'application error'
        : typeof error

  const host: { process?: typeof globalThis.process } = globalThis
  async function acquire(
    mode?: ObserverFaultHistory['mode'],
  ): Promise<FaultCut> {
    const before = established
    const previousMode = host.process?.env.NODE_ENV
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'process')
    let acquiredMode = previousMode ?? 'absent'
    const status = (error: unknown) => ({
      error: kindOfError(error),
      diagnostic: error instanceof Error ? error.message : undefined,
      mode: acquiredMode,
      established: established - before,
    })
    let receipt: true | Promise<void>
    try {
      if (mode === 'absent') Reflect.deleteProperty(globalThis, 'process')
      else if (mode)
        Object.defineProperty(globalThis, 'process', {
          configurable: true,
          value: { env: { NODE_ENV: mode } },
        })
      acquiredMode = host.process?.env.NODE_ENV ?? 'absent'
      receipt = extension.acquireSubset(options)
    } catch (error) {
      return { outcome: 'threw', ...status(error) }
    } finally {
      if (mode) {
        if (descriptor) Object.defineProperty(globalThis, 'process', descriptor)
        else Reflect.deleteProperty(globalThis, 'process')
      }
    }
    try {
      await receipt
      return {
        outcome: 'fulfilled',
        established: established - before,
        mode: acquiredMode,
      }
    } catch (error) {
      return { outcome: 'rejected', ...status(error) }
    }
  }
  try {
    observe('healthy prior acquisition', await acquire())
    if (history.observer === 'missing') observers.delete(fullHash)
    observe('controlled observer state', { removed: !observers.has(fullHash) })
    observe('next acquisition', await acquire(history.mode))
  } finally {
    client.clear()
  }
}
