/**
 * Solid driver for the shared live-query conformance oracles.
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
  localOnlyCollectionOptions,
  sum,
} from '@tanstack/db'
import { batch, createRenderEffect, createRoot, createSignal } from 'solid-js'
import { createStore } from 'solid-js/store'
import { useLiveQuery } from '../src/useLiveQuery'
import { createPublicationLog } from '../../db/tests/conformance/publication-log'
import { conformanceSources } from '../../db/tests/conformance/source-handles'
import {
  expectResultSurface,
  selectedRowKeys,
} from '../../db/tests/conformance/result-laws'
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
        isEnabled: result?.isEnabled,
        health: result?.health,
      })
    },
    // The hook's flags, `state` and `collection` are getters that do not
    // read the resource, so they stay readable when reading `data` throws for
    // an <ErrorBoundary>. They are read first, and a throw from `data` is
    // returned as `dataError` beside them.
    rows() {
      const result = getResult()
      const state = result?.state
      const collection = result?.collection
      try {
        return { data: result?.(), state, collection }
      } catch (dataError) {
        return { data: undefined, state, collection, dataError }
      }
    },
    statusSurface() {
      const result = getResult()
      return {
        status: result?.status,
        isEnabled: result?.isEnabled,
        isLoading: result?.isLoading,
        isReady: result?.isReady,
        isIdle: result?.isIdle,
        isLoadingError: result?.isLoadingError,
        isCrashed: result?.isCrashed,
        isCleanedUp: result?.isCleanedUp,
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

// Set by `mountWithSetupRead` for the one mount it runs.
let setupRead: ((handle: LiveQueryHandle) => void) | undefined

export function inRoot(fn: () => any): {
  getResult: () => any
  dispose: () => void
} {
  let result: any
  let dispose!: () => void
  const atSetup = setupRead
  setupRead = undefined
  withScopeSetup(
    () =>
      createRoot((d) => {
        dispose = d
        result = fn()
        // Still inside the root: Solid runs the binding's effects after it.
        atSetup?.(
          makeHandle(
            () => result,
            () => d(),
          ),
        )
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

// Set by `mountControllableUnread` for the one mount it runs.
let unrecorded = false

function mountControllable<P>(
  build: (q: any, param: P) => any,
  initial: P,
  opts?: { pool?: PooledLiveQueries; gcTime?: number },
): ControllableHandle<P> {
  const [param, setParam] = createSignal<P>(initial)
  const published = createPublicationLog()
  const record = !unrecorded
  unrecorded = false
  const { getResult, dispose } = inRoot(() => {
    const query =
      opts !== undefined && Object.keys(opts).length > 0
        ? // Reading param() in the config accessor makes Solid recompute on change.
          useLiveQuery(() => {
            const value = param()
            return { ...opts, query: (q: any) => build(q, value) }
          })
        : // Reading param() inside the query fn makes Solid recompute on change.
          useLiveQuery((q: any) => build(q, param()))
    // Solid renders the value each render effect reads. At `error` or
    // `crashed` the read throws for an <ErrorBoundary> (`errorSurface`), which
    // renders no rows.
    if (record)
      createRenderEffect(() =>
        published.record(paintedData(query), query.state, query.status),
      )
    return query
  })
  const handle = makeHandle(getResult, dispose)
  return {
    ...handle,
    publications: published.values,
    statePublications: published.stateValues,
    statusPublications: published.statusValues,
    async setParam(next: P, observe?: () => void, observeNow?: () => void) {
      const unchanged = Object.is(next, param())
      // Inside one batch, as an event handler's updates run: a read here
      // comes before Solid runs the binding's effects.
      batch(() => {
        setParam(() => next)
        observeNow?.()
      })
      observe?.()
      // Only the render effect records a change's publications. An
      // unchanged input publishes nothing new: the binding keeps showing
      // its last value, which the log repeats for that step.
      if (unchanged)
        published.record(
          paintedData(getResult()),
          getResult().state,
          getResult().status,
        )
      await settle()
    },
  }
}

/** The rows a render shows: none when the read throws for an <ErrorBoundary>. */
function paintedData(query: () => unknown): unknown {
  try {
    return query()
  } catch {
    return undefined
  }
}

export const solidDriver: LiveQueryDriver = {
  name: `solid`,
  publishesLiveRows: true,
  parameterObservationCut: `synchronous reactive propagation`,
  synchronousReads: true,
  batch,
  rejectedInputReads: `last snapshot`,
  // Solid's runtime wraps a thrown value that is not an Error before any
  // computation or error boundary sees it (decision 19's Solid amendment).
  rejectionReport: `the value or an Error caused by it`,
  // A root runs its effects before `createRoot` returns, so a read after
  // mount would follow them; a component body reads before them.
  mountWithSetupRead(run, atSetup) {
    setupRead = atSetup
    try {
      return run()
    } finally {
      setupRead = undefined
    }
  },
  // Reactive reads decide when the query compiles again.
  comparesQueryIdentity: false,
  disabledRepresentation: `absent`,
  ops: { eq, gt, count, sum, coalesce, groupKeys, createOptimisticAction },
  indexTypes: { basic: BasicIndex, btree: BTreeIndex },
  ...sources,
  wrapSnapshotValue: <T extends object>(value: T) => createStore(value)[0],
  mount,
  mountControllable,
  mountControllableUnread(build, initial, opts) {
    unrecorded = true
    return mountControllable(build, initial, opts)
  },
  mountCollection,
  mountConfig,
  mountDisabled,
  // solid-db routes errors through its createResource/Suspense path: reading an
  // errored query throws (CollectionStateError) for an <ErrorBoundary> to catch,
  // rather than exposing a readable isLoadingError flag. That's a framework idiom, not a
  // gap: the status oracle accepts a throw from a data read at `error` or `crashed`.
  errorSurface: `throw`,
  limits: [],
  features: { serverSnapshot: false, suspense: true, pooledEqFilters: true },
}

// The local-only receiving path of the row snapshot oracle. Its source is a
// real local-only Collection, whose writes pass through Core's draft boundary.
export const solidLocalOnlyDriver: LiveQueryDriver = {
  ...solidDriver,
  name: `solid-local-only`,
  snapshotSourceUsesDraft: true,
  makeSource<T extends { id: string }>(
    initialData: ReadonlyArray<T>,
    collectionId?: string,
    options?: { rowUpdateMode?: `full` },
  ) {
    const collection = createCollection(
      localOnlyCollectionOptions<T>({
        id: collectionId,
        getKey: (row) => row.id,
        initialData: [...initialData],
      }),
    )
    return {
      collection,
      insert: (row: T) => {
        collection.insert(row)
      },
      update: (row: T) => {
        return collection.update(row.id, (draft) => {
          // Local-only sync already replaces full rows. Remove omitted
          // keys from the draft when the shared history requests it.
          if (options?.rowUpdateMode === `full`)
            for (const key of selectedRowKeys(draft))
              if (!Object.hasOwn(row, key)) Reflect.deleteProperty(draft, key)
          Object.assign(draft, row)
        })
      },
      remove: (row: T) => {
        collection.delete(row.id)
      },
    }
  },
}
