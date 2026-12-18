/**
 * React reference production driver for the shared live-query conformance laws.
 *
 * Everything realm-sensitive — collection creation and query operators — is
 * imported here (React package's `@tanstack/db`) and handed to the shared
 * scenarios, so instances match what this package's `useLiveQuery` expects.
 *
 * It states no expected results: the ordinary conformance suite and the
 * conformance oracles judge what it records.
 */
import { act, renderHook } from '@testing-library/react'
import { Suspense, useLayoutEffect } from 'react'
import {
  BTreeIndex,
  BasicIndex,
  DbClient,
  Query,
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
import { useLiveSuspenseQuery } from '../src/useLiveSuspenseQuery'
import { createPublicationLog } from '../../db/tests/conformance/publication-log'
import { conformanceSources } from '../../db/tests/conformance/source-handles'
import { expectResultSurface } from '../../db/tests/conformance/result-laws'
import { rejectReadsAfterRenderError } from './rejected-binding'
import type { RenderHookResult } from '@testing-library/react'
import type { PooledLiveQueries } from '@tanstack/db'
import type {
  ConformanceResult,
  ControllableHandle,
  LiveQueryDriver,
  QueryBuild,
} from '../../db/tests/conformance/contract'

const sources = conformanceSources(
  `conformance-react`,
  createCollection,
  createLiveQueryCollection,
)
export const makeSource = sources.makeSource

function mount(build: QueryBuild) {
  const hook = renderHook(() => useLiveQuery(build as any))
  return makeHandle(hook)
}

function mountCollection(collection: any) {
  const hook = renderHook(() => useLiveQuery(collection))
  return makeHandle(hook)
}

function mountConfig(
  build: QueryBuild,
  opts?: Parameters<LiveQueryDriver[`mountConfig`]>[1],
) {
  const hook = renderHook(() => useLiveQuery({ query: build as any, ...opts }))
  return makeHandle(hook)
}

function mountDisabled() {
  // React's disabled convention: the query callback returns null.
  const hook = renderHook(() => useLiveQuery(() => null as any))
  return makeHandle(hook)
}

export const mountControllableWith = (
  withClient: boolean | DbClient = false,
  suspense = false,
) =>
  function mountControllable<P>(
    build: (q: any, param: P) => any,
    initial: P,
    opts?: { pool?: PooledLiveQueries; gcTime?: number },
  ): ControllableHandle<P> {
    const client =
      withClient instanceof DbClient
        ? withClient
        : withClient
          ? new DbClient()
          : undefined
    const published = createPublicationLog()
    const usePage = suspense ? useLiveSuspenseQuery : useLiveQuery
    let suspended = false
    function Fallback() {
      suspended = true
      return null
    }
    const hook = renderHook(
      ({ param }: { param: P }) => {
        const query = (q: any) => build(q, param)
        const input = client ? build(new Query(), param) : undefined
        // Both retained registrations use the config form for a pooled or
        // caller-retained query.
        const result =
          opts !== undefined && Object.keys(opts).length > 0
            ? usePage({ ...opts, query, client })
            : client
              ? usePage(
                  // A disabled input takes the conditional config form, whose
                  // query callback returns nothing.
                  input === null || input === undefined
                    ? { query, client }
                    : input instanceof Query
                      ? { query: input, client }
                      : { ...input, client },
                )
              : // The callback captures param, so its IR identity changes with it.
                usePage(query)
        // A layout effect records each committed value.
        useLayoutEffect(() => {
          suspended = false
          // A Suspense hook has no status field; it records undefined.
          published.record(
            result.data,
            result.state,
            (result as { status?: unknown }).status,
          )
        })
        return result
      },
      {
        initialProps: { param: initial },
        wrapper: ({ children }) =>
          suspense ? (
            <Suspense fallback={<Fallback />}>{children}</Suspense>
          ) : (
            children
          ),
      },
    )
    const guard = rejectReadsAfterRenderError(hook)
    const handle = makeHandle(hook, suspense)
    return {
      ...handle,
      isSuspended: () => suspended,
      publications: published.values,
      statePublications: published.stateValues,
      statusPublications: published.statusValues,
      async setParam(param: P, observe?: () => void, observeNow?: () => void) {
        // renderHook's rerender commits inside its own synchronous act.
        guard(() => hook.rerender({ param }))
        observeNow?.()
        observe?.()
        await handle.flush()
      },
    }
  }

export function makeHandle(hook: RenderHookResult<any, any>, suspense = false) {
  return {
    collection: () => hook.result.current?.collection ?? null,
    current(): ConformanceResult {
      const r: any = hook.result.current
      // Suspense exposes readiness by returning successfully, not via flags.
      // No result is fabricated while it shows a fallback; the shared pending
      // receiver observes that fallback through isSuspended instead.
      if (suspense) {
        if (!r) throw new Error(`Suspense has no committed result`)
        return {
          ...r,
          status: `ready`,
          isReady: true,
          isLoadingError: false,
          isCrashed: false,
          isSyncError: false,
          isEnabled: true,
        }
      }
      return expectResultSurface({
        data: r?.data,
        state: r?.state,
        status: r?.status,
        isReady: r?.isReady,
        isLoadingError: r?.isLoadingError,
        isCrashed: r?.isCrashed,
        isSyncError: r?.isSyncError,
        // Read react-db's real `isEnabled` field so the suite catches a broken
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
    async flush() {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
    },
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

// The config-object form with a queryKey chosen per step; an undefined key
// leaves the hook to derive the identity.
export const mountKeyedControllableWith = (
  withClient: boolean | DbClient = false,
  suspense = false,
) =>
  function mountKeyedControllable<P>(
    build: (q: any, param: P) => any,
    key: (param: P) => ReadonlyArray<unknown> | undefined,
    initial: P,
  ): ControllableHandle<P> {
    const client =
      withClient instanceof DbClient
        ? withClient
        : withClient
          ? new DbClient()
          : undefined
    const published = createPublicationLog()
    const usePage = suspense ? useLiveSuspenseQuery : useLiveQuery
    let suspended = false
    function Fallback() {
      suspended = true
      return null
    }
    const hook = renderHook(
      ({ param }: { param: P }) => {
        const config = {
          query: (q: any) => build(q, param),
          queryKey: key(param),
          client,
        } as any
        const result = usePage(config)
        useLayoutEffect(() => {
          suspended = false
          // A Suspense hook has no status field; it records undefined.
          published.record(
            result.data,
            result.state,
            (result as { status?: unknown }).status,
          )
        })
        return result
      },
      {
        initialProps: { param: initial },
        wrapper: ({ children }) =>
          suspense ? (
            <Suspense fallback={<Fallback />}>{children}</Suspense>
          ) : (
            children
          ),
      },
    )
    const guard = rejectReadsAfterRenderError(hook)
    const handle = makeHandle(hook, suspense)
    return {
      ...handle,
      isSuspended: () => suspended,
      publications: published.values,
      statePublications: published.stateValues,
      statusPublications: published.statusValues,
      async setParam(param: P, observe?: () => void, observeNow?: () => void) {
        // renderHook's rerender commits inside its own synchronous act.
        guard(() => hook.rerender({ param }))
        observeNow?.()
        observe?.()
        await handle.flush()
      },
    }
  }

export const reactDriver: LiveQueryDriver = {
  name: `react`,
  parameterObservationCut: `committed synchronous rerender`,
  synchronousReads: false,
  // Each render re-runs the query input and compares its identity.
  comparesQueryIdentity: true,
  disabledRepresentation: `absent`,
  ops: { eq, gt, count, sum, coalesce, groupKeys, createOptimisticAction },
  indexTypes: { basic: BasicIndex, btree: BTreeIndex },
  ...sources,
  mount,
  mountControllable: mountControllableWith(),
  mountKeyedControllable: mountKeyedControllableWith(),
  mountCollection,
  mountConfig,
  mountDisabled,
  limits: [],
  features: { serverSnapshot: true, suspense: true, pooledEqFilters: true },
}

/**
 * The registration named `react (dependency list)`: the same driver under its
 * historical name, which keeps the property ids and replay coordinates of the
 * removed dependency-list API. It is not a second production path.
 */
export const reactDependencyListDriver: LiveQueryDriver = {
  ...reactDriver,
  name: `react (dependency list)`,
}
