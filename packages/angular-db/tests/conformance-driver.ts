/**
 * Angular driver for the shared live-query conformance oracles.
 * This module is the production driver; it states no expected results.
 *
 * `injectLiveQuery` needs an injection context, so each mount runs inside a
 * child `EnvironmentInjector` created off TestBed's; `unmount` calls
 * `injector.destroy()`, firing the `DestroyRef` cleanup. Result signals are read
 * after settling, and the shared shape oracle also reads them synchronously
 * after a parameter change before effects. Controllable inputs use `{ params, query }`
 * form driven by a signal.
 *
 */
import { afterEach, beforeEach, expect } from 'vitest'
import {
  EnvironmentInjector,
  ErrorHandler,
  createEnvironmentInjector,
  effect,
  runInInjectionContext,
  signal,
} from '@angular/core'
import { TestBed } from '@angular/core/testing'
import {
  BTreeIndex,
  BasicIndex,
  coalesce,
  count,
  createCollection,
  createLiveQueryCollection,
  createOptimisticAction,
  eq,
  groupKeys,
  gt,
  sum,
} from '@tanstack/db'
import { injectLiveQuery } from '../src/index'
import { createPublicationLog } from '../../db/tests/conformance/publication-log'
import { conformanceSources } from '../../db/tests/conformance/source-handles'
import { expectResultSurface } from '../../db/tests/conformance/result-laws'
import { withScopeSetup } from '../../db/tests/conformance/scope-setup'
import type { PooledLiveQueries } from '@tanstack/db'
import type {
  ConformanceResult,
  ControllableHandle,
  LiveQueryDriver,
  LiveQueryHandle,
  QueryBuild,
} from '../../db/tests/conformance/contract'

const sources = conformanceSources(
  `conformance-angular`,
  createCollection,
  createLiveQueryCollection,
)

export async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 50))
}

// Angular reports an error that a binding's root effect throws, such as a
// rejected query input, to the application ErrorHandler. The driver records
// them, and a handle rethrows the first one reported since it mounted on its
// next read or flush: that is the rejection the contract observes. Mounts that
// fail run one at a time, so this attributes each error to its mount. Every
// recorded error must be claimed by a read before its test ends, so an error
// that no scenario expects still fails its test.
const reported: Array<{ error: unknown; claimed: boolean }> = []
const reportedSince = new WeakMap<object, number>()

/** Install the TestBed harness that every Angular conformance test uses. */
export function installAngularTestBed(): void {
  beforeEach(() => {
    reported.length = 0
    TestBed.resetTestingModule()
    TestBed.configureTestingModule({
      rethrowApplicationErrors: false,
      providers: [
        {
          provide: ErrorHandler,
          useValue: {
            handleError: (error: unknown) =>
              reported.push({ error, claimed: false }),
          },
        },
      ],
    })
  })

  afterEach(() => {
    expect(
      reported.filter(({ claimed }) => !claimed).map(({ error }) => error),
      `errors reported to ErrorHandler that no read observed`,
    ).toEqual([])
  })
}

function rethrowReported(result: any): void {
  const entry = reported.slice(reportedSince.get(result) ?? 0)[0]
  if (entry) {
    entry.claimed = true
    throw entry.error
  }
}

export function makeHandle(result: any, destroy: () => void): LiveQueryHandle {
  return {
    // The contract's `null` for no Collection; `rows()` keeps the hook's raw
    // `undefined`.
    collection: () => result.collection() ?? null,
    current(): ConformanceResult {
      rethrowReported(result)
      return expectResultSurface({
        data: result.data(),
        state: result.state(),
        status: result.status(),
        isReady: result.isReady(),
        isLoadingError: result.isLoadingError(),
        isCrashed: result.isCrashed(),
        isSyncError: result.isSyncError(),
        isEnabled: result.isEnabled(),
        health: result.health(),
      })
    },
    rows() {
      return {
        data: result.data(),
        state: result.state(),
        collection: result.collection(),
      }
    },
    statusSurface() {
      return {
        status: result.status?.(),
        isEnabled: result.isEnabled?.(),
        isLoading: result.isLoading?.(),
        isReady: result.isReady?.(),
        isIdle: result.isIdle?.(),
        isLoadingError: result.isLoadingError?.(),
        isCrashed: result.isCrashed?.(),
        isCleanedUp: result.isCleanedUp?.(),
        isSyncError: result.isSyncError?.(),
        health: result.health?.(),
      }
    },
    async flush() {
      await settle()
      rethrowReported(result)
    },
    async apply(fn: () => void) {
      fn()
      await settle()
      rethrowReported(result)
    },
    unmount() {
      destroy()
    },
  }
}

export function inCtx(fn: () => any): { result: any; destroy: () => void } {
  const parent = TestBed.inject(EnvironmentInjector)
  const since = reported.length
  const injector = createEnvironmentInjector([], parent)
  let result: any
  withScopeSetup(
    () =>
      runInInjectionContext(injector, () => {
        result = fn()
      }),
    () => injector.destroy(),
  )
  if (result && typeof result === `object`) reportedSince.set(result, since)
  return { result, destroy: () => injector.destroy() }
}

function mount(build: QueryBuild) {
  const { result, destroy } = inCtx(() => injectLiveQuery(build as any))
  return makeHandle(result, destroy)
}

function mountCollection(collection: any) {
  const { result, destroy } = inCtx(() => injectLiveQuery(collection))
  return makeHandle(result, destroy)
}

function mountConfig(
  build: QueryBuild,
  opts?: Parameters<LiveQueryDriver[`mountConfig`]>[1],
) {
  const { result, destroy } = inCtx(() =>
    injectLiveQuery({ query: build, ...opts }),
  )
  return makeHandle(result, destroy)
}

function mountDisabled() {
  const { result, destroy } = inCtx(() => injectLiveQuery(() => null))
  return makeHandle(result, destroy)
}

function mountControllable<P>(
  build: (q: any, param: P) => any,
  initial: P,
  opts?: { pool?: PooledLiveQueries; gcTime?: number },
): ControllableHandle<P> {
  const param = signal<P>(initial)
  const published = createPublicationLog()
  const { result, destroy } = inCtx(() => {
    const query = injectLiveQuery({
      params: () => ({ value: param() }),
      query: ({ params, q }: any) => build(q, params.value),
      pool: opts?.pool,
      // Forward an explicit `gcTime: undefined` too: the config's keys decide
      // whether it pools.
      ...(opts && `gcTime` in opts && { gcTime: opts.gcTime }),
    })
    // Angular renders the value each effect run reads.
    effect(() => {
      published.record(query.data(), query.state(), query.status())
    })
    return query
  })
  const handle = makeHandle(result, destroy)
  return {
    ...handle,
    publications: published.values,
    statePublications: published.stateValues,
    statusPublications: published.statusValues,
    async setParam(next: P, observe?: () => void, observeNow?: () => void) {
      const unchanged = Object.is(next, param())
      param.set(next)
      // Public Signal reads can compile the new input before effects run.
      // Do not tick or await before the shared oracle makes these reads.
      observeNow?.()
      observe?.()
      // The first paint after the change: the framework has flushed its
      // reactive work, but no later task has run.
      TestBed.tick()
      // Only the effect records a change's publications. An
      // unchanged input publishes nothing new: the binding keeps showing
      // its last value, which the log repeats for that step.
      if (unchanged)
        published.record(result.data(), result.state(), result.status())
      await settle()
    },
  }
}

export const angularDriver: LiveQueryDriver = {
  name: `angular`,
  parameterObservationCut: `synchronous Signal read before effects`,
  synchronousReads: true,
  // Reactive reads decide when the query compiles again.
  comparesQueryIdentity: false,
  disabledRepresentation: `absent`,
  ops: { eq, gt, count, sum, coalesce, groupKeys, createOptimisticAction },
  indexTypes: { basic: BasicIndex, btree: BTreeIndex },
  ...sources,
  mount,
  mountControllable,
  mountCollection,
  mountConfig,
  mountDisabled,
  limits: [],
  features: { serverSnapshot: false, suspense: false, pooledEqFilters: true },
}
