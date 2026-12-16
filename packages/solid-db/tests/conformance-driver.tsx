/**
 * Solid driver for the shared live-query conformance suite.
 * This module is the production driver; it states no expected results.
 *
 * Each mount runs inside a `createRoot` so `unmount` disposes via the captured
 * dispose fn; the root stays alive between mount and reads so Solid's reactive
 * getters stay current. Solid auto-tracks signals, so controllable inputs use a
 * signal read inside the query fn (no deps array). Collection/config inputs are
 * passed as accessors, per Solid's arity-based input detection.
 *
 */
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
import {
  createEffect,
  createRoot,
  createSignal,
  createStore,
  flush,
} from 'solid-js'
import { useLiveQuery } from '../src/useLiveQuery'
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
  `conformance-solid`,
  createCollection,
  createLiveQueryCollection,
)
export const makeSource = sources.makeSource

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 10))
}

export function makeHandle(
  getResult: () => any,
  dispose: () => void,
): LiveQueryHandle {
  return {
    collection: () => getResult()?.collection ?? null,
    current(): ConformanceResult {
      const result = getResult()
      return expectResultSurface({
        data: result?.(),
        state: result?.state,
        status: result?.status,
        isReady: result?.isReady,
        isLoadingError: result?.isLoadingError,
        isCrashed: result?.isCrashed,
        isSyncError: result?.isSyncError,
        // solid-db exposes no `isEnabled`; derive it from status (status-derived).
        isEnabled: result?.status !== `disabled`,
        health: result?.health,
      })
    },
    // The hook's flags are their own reactive values, so they stay readable
    // when reading `data` throws for an <Errored> boundary.
    statusSurface() {
      const result = getResult()
      return {
        status: result?.status,
        isReady: result?.isReady,
        isLoadingError: result?.isLoadingError,
        isCrashed: result?.isCrashed,
        isSyncError: result?.isSyncError,
        health: result?.health,
      }
    },
    flush: settle,
    async apply(fn: () => void) {
      fn()
      await settle()
    },
    unmount() {
      dispose()
    },
  }
}

export function inRoot(fn: () => any): {
  getResult: () => any
  dispose: () => void
} {
  let result: any
  let dispose!: () => void
  withScopeSetup(
    () =>
      createRoot((d) => {
        dispose = d
        result = fn()
      }),
    () => dispose(),
  )
  return { getResult: () => result, dispose }
}

function mount(build: QueryBuild) {
  const { getResult, dispose } = inRoot(() => useLiveQuery(build as any))
  return makeHandle(getResult, dispose)
}

function mountCollection(collection: any) {
  // Solid accepts a pre-created collection via an accessor.
  const { getResult, dispose } = inRoot(() => useLiveQuery(() => collection))
  return makeHandle(getResult, dispose)
}

function mountConfig(
  build: QueryBuild,
  opts?: Parameters<LiveQueryDriver[`mountConfig`]>[1],
) {
  // Solid accepts the config-object form via an accessor.
  const { getResult, dispose } = inRoot(() =>
    useLiveQuery(() => ({ query: build, ...opts })),
  )
  return makeHandle(getResult, dispose)
}

function mountDisabled() {
  // Disabled: an accessor returning null.
  const { getResult, dispose } = inRoot(() => useLiveQuery(() => null))
  return makeHandle(getResult, dispose)
}

function mountControllable<P>(
  build: (q: any, param: P) => any,
  initial: P,
  opts?: { pool?: PooledLiveQueries; gcTime?: number },
): ControllableHandle<P> {
  // A parameter is data. Solid 2 reads a function value as the writable
  // derived form, so the signal holds `unknown` and narrows at its reads.
  const [param, setParam] = createSignal<unknown>(initial)
  const published = createPublicationLog()
  const { getResult, dispose } = inRoot(() => {
    const query =
      opts !== undefined && Object.keys(opts).length > 0
        ? // Reading param() in the config accessor makes Solid recompute on change.
          useLiveQuery(() => {
            const value = param() as P
            return { ...opts, query: (q: any) => build(q, value) }
          })
        : // Reading param() inside the query fn makes Solid recompute on change.
          useLiveQuery((q: any) => build(q, param() as P))
    // Each read the binding publishes is recorded. The copy reads the rows
    // and the keyed map's values, so it belongs to the tracked phase; Solid 2
    // runs the effect in the turn the change landed in, and the driver flushes
    // and records at its cut as well. A rejected input throws from the read:
    // that publishes no rows and must not escape as an uncaught error, which
    // Solid 2 answers by halting the reactive system.
    createEffect(() => published.record(query(), query.state), {
      effect: () => {},
      error: () => {},
    })
    return query
  })
  const handle = makeHandle(getResult, dispose)
  return {
    ...handle,
    publications: published.values,
    statePublications: published.stateValues,
    async setParam(next: P, observe?: () => void) {
      setParam(() => next)
      // Solid 2 propagates on flush: apply the change now so the first paint
      // after it has run the framework's reactive work, but no later task.
      flush()
      observe?.()
      published.record(getResult()(), getResult().state)
      await settle()
    },
  }
}

export const solidDriver: LiveQueryDriver = {
  name: `solid`,
  parameterObservationCut: `synchronous reactive propagation`,
  // Reactive reads decide when the query compiles again.
  comparesQueryIdentity: false,
  disabledRepresentation: `empty-reactive`,
  ops: { eq, gt, count, sum, coalesce, groupKeys, createOptimisticAction },
  indexTypes: { basic: BasicIndex, btree: BTreeIndex },
  ...sources,
  wrapSnapshotValue: <T extends object>(value: T) =>
    createStore(value as Record<PropertyKey, unknown>)[0] as T,
  mount,
  mountControllable,
  mountCollection,
  mountConfig,
  mountDisabled,
  // Reading the accessor of a query whose first load failed, or whose
  // Collection crashed, throws an Error for an <Errored> boundary to catch.
  // That is Solid's error idiom, not a gap: the error-status scenario is
  // parametrized to assert it through the boundary.
  errorSurface: `throw`,
  limits: [],
  features: { serverSnapshot: false, suspense: true, pooledEqFilters: true },
}
