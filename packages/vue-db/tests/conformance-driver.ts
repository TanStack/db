/**
 * Vue driver for the shared live-query conformance oracles.
 * This module is the production driver; it states no expected results.
 *
 * Realm-sensitive pieces (collection factories, query operators) are imported
 * from Vue's `@tanstack/db` and handed to the shared oracles. Vue composables
 * run inside an `effectScope` so `unmount` can dispose them via `scope.stop()`,
 * which triggers the `watchEffect` `onInvalidate` cleanup.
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
import { effectScope, nextTick, ref, watch } from 'vue'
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
  `conformance-vue`,
  createCollection,
  createLiveQueryCollection,
)

async function settle() {
  await nextTick()
  await new Promise((resolve) => setTimeout(resolve, 10))
}

export function makeHandle(result: any, scope: ReturnType<typeof effectScope>) {
  const handle: LiveQueryHandle = {
    collection: () => result.collection?.value ?? null,
    current(): ConformanceResult {
      return expectResultSurface({
        data: result.data?.value,
        state: result.state?.value,
        status: result.status?.value,
        isReady: result.isReady?.value,
        isLoadingError: result.isLoadingError?.value,
        isCrashed: result.isCrashed?.value,
        isSyncError: result.isSyncError?.value,
        // Read the hook's real `isEnabled` field so the suite catches a broken
        // one instead of deriving it from status.
        isEnabled: result.isEnabled?.value,
        health: result.health?.value,
      })
    },
    rows() {
      return {
        data: result.data?.value,
        state: result.state?.value,
        collection: result.collection?.value,
      }
    },
    statusSurface() {
      return {
        status: result.status?.value,
        isEnabled: result.isEnabled?.value,
        isLoading: result.isLoading?.value,
        isReady: result.isReady?.value,
        isIdle: result.isIdle?.value,
        isLoadingError: result.isLoadingError?.value,
        isCrashed: result.isCrashed?.value,
        isCleanedUp: result.isCleanedUp?.value,
        isSyncError: result.isSyncError?.value,
        health: result.health?.value,
      }
    },
    flush: settle,
    async apply(fn: () => void) {
      fn()
      await settle()
    },
    unmount() {
      scope.stop()
    },
  }
  return handle
}

export function runInScope<R>(fn: () => R): {
  result: R
  scope: ReturnType<typeof effectScope>
} {
  const scope = effectScope()
  let result!: R
  withScopeSetup(
    () =>
      scope.run(() => {
        result = fn()
      }),
    () => scope.stop(),
  )
  return { result, scope }
}

function mount(build: QueryBuild) {
  const { result, scope } = runInScope(() => useLiveQuery(build as any))
  return makeHandle(result, scope)
}

function mountCollection(collection: any) {
  const { result, scope } = runInScope(() => useLiveQuery(collection))
  return makeHandle(result, scope)
}

function mountConfig(
  build: QueryBuild,
  opts?: Parameters<LiveQueryDriver[`mountConfig`]>[1],
) {
  const { result, scope } = runInScope(() =>
    useLiveQuery({ query: build, ...opts } as any),
  )
  return makeHandle(result, scope)
}

function mountDisabled() {
  // Vue's disabled convention: the query callback returns undefined.
  const { result, scope } = runInScope(() =>
    useLiveQuery(() => undefined as any),
  )
  return makeHandle(result, scope)
}

// Set by `mountControllableUnread` for the one mount it runs.
let unrecorded = false

// How a parameter change reaches the hook. `tracked`: the query callback
// reads the parameter's ref, so Vue's own tracking sees the change.
// `dependency list`: the callback reads a plain copy that Vue cannot track,
// so only the dependency list tells the hook that the parameter changed.
type ParameterPath = `tracked` | `dependency list`

function mountControllable<P>(
  build: (q: any, param: P) => any,
  initial: P,
  opts?: { pool?: PooledLiveQueries; gcTime?: number },
): ControllableHandle<P> {
  return mountControllableOn(`tracked`, build, initial, opts)
}

function mountControllableOn<P>(
  path: ParameterPath,
  build: (q: any, param: P) => any,
  initial: P,
  opts?: { pool?: PooledLiveQueries; gcTime?: number },
): ControllableHandle<P> {
  const record = !unrecorded
  unrecorded = false
  const param = ref(initial) as { value: P }
  const untracked = { value: initial }
  const current = () => (path === `tracked` ? param.value : untracked.value)
  const published = createPublicationLog()
  const { result, scope } = runInScope(() => {
    const query =
      opts !== undefined && Object.keys(opts).length > 0
        ? useLiveQuery(
            {
              ...opts,
              query: (q: any) => build(q, current()),
            } as any,
            [() => param.value],
          )
        : useLiveQuery((q: any) => build(q, current()), [() => param.value])
    // Vue renders the value present at each pre-flush.
    if (record)
      watch(
        // A disabled input has no state map, whatever the overload's type says.
        () => [
          query.data.value,
          query.status.value,
          [
            ...((
              query.state.value as Map<unknown, unknown> | undefined
            )?.values() ?? []),
          ],
        ],
        ([data, status]) => published.record(data, query.state.value, status),
        { flush: `pre`, immediate: true },
      )
    return query
  })
  const handle = makeHandle(result, scope)
  return {
    ...handle,
    publications: published.values,
    statePublications: published.stateValues,
    statusPublications: published.statusValues,
    async setParam(next: P, observe?: () => void, observeNow?: () => void) {
      const unchanged = Object.is(next, param.value)
      untracked.value = next
      param.value = next
      // Refs and computed values read synchronously, before Vue flushes.
      observeNow?.()
      // The first paint after the change: the framework has flushed its
      // reactive work, but no later task has run.
      await nextTick()
      observe?.()
      // Only the pre-flush watcher records a change's publications. An
      // unchanged input publishes nothing new: the binding keeps showing
      // its last value, which the log repeats for that step.
      if (unchanged)
        published.record(
          result.data.value,
          result.state.value,
          result.status.value,
        )
      await settle()
    },
  }
}

/** The Vue driver whose parameter changes reach the hook only through its dependency list. */
export function mountDependencyListControllable<P>(
  build: (q: any, param: P) => any,
  initial: P,
  opts?: { pool?: PooledLiveQueries; gcTime?: number },
): ControllableHandle<P> {
  return mountControllableOn(`dependency list`, build, initial, opts)
}

export const vueDriver: LiveQueryDriver = {
  name: `vue`,
  parameterObservationCut: `nextTick before a later task`,
  synchronousReads: true,
  rejectedInputReads: `last snapshot`,
  // Reactive reads decide when the query compiles again.
  comparesQueryIdentity: false,
  disabledRepresentation: `absent`,
  ops: { eq, gt, count, sum, coalesce, groupKeys, createOptimisticAction },
  indexTypes: { basic: BasicIndex, btree: BTreeIndex },
  ...sources,
  mount,
  mountControllable,
  mountControllableUnread(build, initial, opts) {
    unrecorded = true
    return mountControllable(build, initial, opts)
  },
  mountCollection,
  mountConfig,
  mountDisabled,
  limits: [],
  features: { serverSnapshot: false, suspense: false, pooledEqFilters: true },
}
