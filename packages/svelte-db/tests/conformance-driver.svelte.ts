/**
 * Svelte production driver for the shared live-query conformance laws.
 *
 * Svelte 5 runes: each mount runs inside a persistent `$effect.root` so the
 * internal `$effect` keeps updating rune state after mount; `unmount` disposes
 * the root. Reads happen after `flushSync()`. Realm-sensitive pieces come from
 * Svelte's `@tanstack/db`.
 *
 * It states no expected results: the ordinary conformance suite and the
 * conformance oracles judge what it records.
 */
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
import { flushSync, untrack } from 'svelte'
import { useLiveQuery } from '../src/useLiveQuery.svelte.js'
import { createPublicationLog } from '../../db/tests/conformance/publication-log'
import { conformanceSources } from '../../db/tests/conformance/source-handles'
import { expectResultSurface } from '../../db/tests/conformance/result-laws'
import type { PooledLiveQueries } from '@tanstack/db'
import type {
  ConformanceResult,
  ControllableHandle,
  LiveQueryDriver,
  LiveQueryHandle,
  QueryBuild,
} from '../../db/tests/conformance/contract'

const sources = conformanceSources(
  `conformance-svelte`,
  createCollection,
  createLiveQueryCollection,
)

async function settle() {
  flushSync()
  await new Promise((resolve) => setTimeout(resolve, 10))
  flushSync()
}

export function makeHandle(
  getQuery: () => any,
  dispose: () => void,
): LiveQueryHandle {
  return {
    collection: () => getQuery()?.collection ?? null,
    current(): ConformanceResult {
      const query = getQuery()
      return expectResultSurface({
        data: query?.data,
        state: query?.state,
        status: query?.status,
        isReady: query?.isReady,
        isLoadingError: query?.isLoadingError,
        isCrashed: query?.isCrashed,
        isSyncError: query?.isSyncError,
        health: query?.health,
        // The hook's own field, projected from the live-query observer snapshot.
        isEnabled: query?.isEnabled,
      })
    },
    rows() {
      return {
        data: getQuery()?.data,
        state: getQuery()?.state,
        collection: getQuery()?.collection,
      }
    },
    statusSurface() {
      return {
        status: getQuery()?.status,
        isEnabled: getQuery()?.isEnabled,
        isLoading: getQuery()?.isLoading,
        isReady: getQuery()?.isReady,
        isIdle: getQuery()?.isIdle,
        isLoadingError: getQuery()?.isLoadingError,
        isCrashed: getQuery()?.isCrashed,
        isCleanedUp: getQuery()?.isCleanedUp,
        isSyncError: getQuery()?.isSyncError,
        health: getQuery()?.health,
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

function mount(build: QueryBuild) {
  let query: any
  const dispose = $effect.root(() => {
    query = useLiveQuery(build as any)
  })
  return makeHandle(() => query, dispose)
}

function mountCollection(collection: any) {
  let query: any
  const dispose = $effect.root(() => {
    query = useLiveQuery(collection)
  })
  return makeHandle(() => query, dispose)
}

function mountConfig(
  build: QueryBuild,
  opts?: Parameters<LiveQueryDriver[`mountConfig`]>[1],
) {
  let query: any
  const dispose = $effect.root(() => {
    query = useLiveQuery({ query: build, ...opts } as any)
  })
  return makeHandle(() => query, dispose)
}

function mountDisabled() {
  // Svelte's disabled convention: the query callback returns null.
  let query: any
  const dispose = $effect.root(() => {
    query = useLiveQuery(() => null as any)
  })
  return makeHandle(() => query, dispose)
}

// How a parameter change reaches a hook without a client. `tracked`: the
// query callback reads the parameter's state, so Svelte's own tracking sees
// the change. `dependency list`: the callback reads it untracked, so only the
// dependency list tells the hook that the parameter changed.
export const mountControllableWith = (
  withClient: boolean | DbClient = false,
  path: `tracked` | `dependency list` = `tracked`,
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
    // The DbClient form has no pool or gcTime option to pass them to.
    if (client && opts)
      throw new Error(`the DbClient controllable driver takes no options`)
    let param = $state(initial)
    const current = () => (path === `tracked` ? param : untrack(() => param))
    let query: any
    const published = createPublicationLog()
    const dispose = $effect.root(() => {
      query = client
        ? useLiveQuery(() => {
            const input = build(new Query(), param)
            // A disabled input returns nothing; the hook keeps its claims.
            if (input === null || input === undefined) return input
            return input instanceof Query
              ? { query: input, client }
              : { ...input, client }
          })
        : opts !== undefined && Object.keys(opts).length > 0
          ? useLiveQuery(
              { ...opts, query: (q: any) => build(q, current()) } as any,
              [() => param],
            )
          : useLiveQuery((q: any) => build(q, current()), [() => param])
      // Svelte renders the value each pre-effect run reads.
      $effect.pre(() => {
        published.record(query.data, query.state, query.status)
      })
    })
    const handle = makeHandle(() => query, dispose)
    return {
      ...handle,
      publications: published.values,
      statePublications: published.stateValues,
      statusPublications: published.statusValues,
      async setParam(next: P, observe?: () => void, observeNow?: () => void) {
        const unchanged = Object.is(next, param)
        param = next
        // Getters read synchronously, before Svelte flushes.
        observeNow?.()
        // The first paint after the change: the framework has flushed its
        // reactive work, but no later task has run.
        flushSync()
        observe?.()
        // Only the pre-effect records a change's publications. An
        // unchanged input publishes nothing new: the binding keeps showing
        // its last value, which the log repeats for that step.
        if (unchanged) published.record(query.data, query.state, query.status)
        await settle()
      },
    }
  }

// Keyed inputs exist only for a DbClient-backed binding, which compares
// query identity. The caller owns the client and cleans it up.
export const mountKeyedControllableWith =
  (client: DbClient) =>
  <P>(
    build: (q: any, param: P) => any,
    key: (param: P) => ReadonlyArray<unknown> | undefined,
    initial: P,
  ): ControllableHandle<P> =>
    mountControllableWith(client)(
      (q, param: P) => ({ query: build(q, param), queryKey: key(param) }),
      initial,
    )

export const svelteDriver: LiveQueryDriver = {
  name: `svelte`,
  parameterObservationCut: `flushSync before a later task`,
  synchronousReads: true,
  // Reactive reads decide when the query compiles again.
  comparesQueryIdentity: false,
  disabledRepresentation: `absent`,
  ops: { eq, gt, count, sum, coalesce, groupKeys, createOptimisticAction },
  indexTypes: { basic: BasicIndex, btree: BTreeIndex },
  ...sources,
  mount,
  mountControllable: mountControllableWith(),
  mountCollection,
  mountConfig,
  mountDisabled,
  limits: [],
  features: { serverSnapshot: false, suspense: false, pooledEqFilters: true },
}
