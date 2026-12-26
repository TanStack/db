/**
 * Preact driver for the shared live-query conformance oracles.
 * This module is the production driver; it states no expected results.
 *
 * Everything realm-sensitive — collection creation and query operators — is
 * imported here (Preact package's `@tanstack/db`) and handed to the shared
 * oracles, so instances match what this package's `useLiveQuery` expects.
 *
 * Observation cut: `render-probe.ts` records the hook result at each Preact
 * commit. `flush` is one `act` around a macrotask, so framework updates and
 * core sync settle before the suite reads the last committed result. A
 * rejected query throws from the mount or from `setParam`'s rerender.
 *
 * `mountControllable` captures its parameter in the query callback instead of
 * passing a dependency list. The hook derives identity from the query IR, so
 * this exercises recompilation through the public API that Preact offers.
 *
 */
import { act } from 'preact/test-utils'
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
import { useLiveQuery } from '../src/useLiveQuery'
import { createPublicationLog } from '../../db/tests/conformance/publication-log'
import { conformanceSources } from '../../db/tests/conformance/source-handles'
import { expectResultSurface } from '../../db/tests/conformance/result-laws'
import { renderHook, settle } from './render-probe'
import type { MountedHook } from './render-probe'
import type { PooledLiveQueries } from '@tanstack/db'
import type {
  ConformanceResult,
  ControllableHandle,
  LiveQueryDriver,
  LiveQueryHandle,
  QueryBuild,
} from '../../db/tests/conformance/contract'

const sources = conformanceSources(
  `conformance-preact`,
  createCollection,
  createLiveQueryCollection,
)

function makeHandle(hook: MountedHook<any>): LiveQueryHandle {
  return {
    collection: () => hook.result.current?.collection ?? null,
    current(): ConformanceResult {
      const r: any = hook.result.current
      return expectResultSurface({
        data: r?.data,
        state: r?.state,
        status: r?.status,
        isReady: r?.isReady,
        isLoadingError: r?.isLoadingError,
        isCrashed: r?.isCrashed,
        isSyncError: r?.isSyncError,
        // Read the hook's real `isEnabled` field so the suite catches a broken
        // one (deriving from status would mask it).
        isEnabled: r?.isEnabled,
        health: r?.health,
      })
    },
    rows() {
      return {
        data: hook.result.current?.data,
        state: hook.result.current?.state,
        collection: hook.result.current?.collection,
      }
    },
    statusSurface() {
      return {
        status: hook.result.current?.status,
        isEnabled: hook.result.current?.isEnabled,
        isLoading: hook.result.current?.isLoading,
        isReady: hook.result.current?.isReady,
        isIdle: hook.result.current?.isIdle,
        isLoadingError: hook.result.current?.isLoadingError,
        isCrashed: hook.result.current?.isCrashed,
        isCleanedUp: hook.result.current?.isCleanedUp,
        isSyncError: hook.result.current?.isSyncError,
        health: hook.result.current?.health,
      }
    },
    flush: settle,
    async apply(fn: () => void) {
      await act(async () => {
        fn()
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
    },
    unmount() {
      hook.unmount()
    },
  }
}

function mount(build: QueryBuild) {
  return makeHandle(renderHook(() => useLiveQuery(build as any)))
}

function mountCollection(collection: any) {
  return makeHandle(renderHook(() => useLiveQuery(collection)))
}

function mountConfig(
  build: QueryBuild,
  opts?: Parameters<LiveQueryDriver[`mountConfig`]>[1],
) {
  return makeHandle(
    renderHook(() => useLiveQuery({ query: build as any, ...opts })),
  )
}

function mountDisabled() {
  // Preact's disabled convention: the query callback returns null.
  return makeHandle(renderHook(() => useLiveQuery(() => null as any)))
}

function mountControllable<P>(
  build: (q: any, param: P) => any,
  initial: P,
  opts?: { pool?: PooledLiveQueries; gcTime?: number },
): ControllableHandle<P> {
  const published = createPublicationLog()
  const hook = renderHook(
    ({ param }: { param: P }) =>
      opts !== undefined && Object.keys(opts).length > 0
        ? // The config form derives identity from the query on each render.
          useLiveQuery({ ...opts, query: (q: any) => build(q, param) })
        : useLiveQuery((q: any) => build(q, param)),
    {
      initialProps: { param: initial },
      onCommit: (result) =>
        published.record(result.data, result.state, result.status),
    },
  )
  const handle = makeHandle(hook)
  return {
    ...handle,
    publications: published.values,
    statePublications: published.stateValues,
    statusPublications: published.statusValues,
    async setParam(param: P, observe?: () => void, observeNow?: () => void) {
      hook.rerender({ param })
      observeNow?.()
      observe?.()
      await settle()
    },
  }
}

// The config-object form with a queryKey chosen per step; an undefined key
// leaves the hook to derive the identity.
function mountKeyedControllable<P>(
  build: (q: any, param: P) => any,
  key: (param: P) => ReadonlyArray<unknown> | undefined,
  initial: P,
): ControllableHandle<P> {
  const published = createPublicationLog()
  const hook = renderHook(
    ({ param }: { param: P }) =>
      useLiveQuery({
        query: (q: any) => build(q, param),
        queryKey: key(param),
      } as any),
    {
      initialProps: { param: initial },
      onCommit: (result) =>
        published.record(result.data, result.state, result.status),
    },
  )
  const handle = makeHandle(hook)
  return {
    ...handle,
    publications: published.values,
    statePublications: published.stateValues,
    statusPublications: published.statusValues,
    async setParam(param: P, observe?: () => void, observeNow?: () => void) {
      hook.rerender({ param })
      observeNow?.()
      observe?.()
      await settle()
    },
  }
}

export const preactDriver: LiveQueryDriver = {
  name: `preact`,
  parameterObservationCut: `committed synchronous rerender`,
  synchronousReads: false,
  // Each render re-runs the query input and compares its identity.
  comparesQueryIdentity: true,
  disabledRepresentation: `absent`,
  ops: { eq, gt, count, sum, coalesce, groupKeys, createOptimisticAction },
  indexTypes: { basic: BasicIndex, btree: BTreeIndex },
  ...sources,
  mount,
  mountControllable,
  mountKeyedControllable,
  mountCollection,
  mountConfig,
  mountDisabled,
  limits: [],
  features: { serverSnapshot: false, suspense: false, pooledEqFilters: true },
}
