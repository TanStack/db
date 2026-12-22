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
    // The hook's flags, `state` and `collection` are their own reactive
    // values, so they stay readable when reading `data` throws for an
    // <Errored> boundary. They are read first, and a throw from `data` is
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
  // A parameter is data. Solid 2 reads a function value as the writable
  // derived form, so the signal holds `unknown` and narrows at its reads.
  const [param, setParam] = createSignal<unknown>(initial)
  const published = createPublicationLog()
  const record = !unrecorded
  unrecorded = false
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
    // Each value the binding publishes is recorded. The copy reads the rows
    // and the keyed map's values, so it belongs to the tracked phase; Solid 2
    // runs the effect at the flush after a change. At `error` or `crashed`
    // before readiness the read throws for an <Errored> boundary
    // (`errorSurface`), which renders no rows. An error the effect does not
    // catch must not escape: Solid 2 answers it by halting the reactive
    // system.
    if (record)
      createEffect(
        () => published.record(paintedData(query), query.state, query.status),
        { effect: () => {}, error: () => {} },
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
      setParam(() => next)
      // Solid 2 holds every write until it flushes, and no read sees the
      // change before then. Its flush is the commit point: the first read
      // after the change follows it, as a render-based hook's reads follow
      // its committed rerender.
      flush()
      observeNow?.()
      observe?.()
      // Only the effect records a change's publications. An unchanged input
      // publishes nothing new: the binding keeps showing its last value,
      // which the log repeats for that step.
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
  parameterObservationCut: `the flush after the input change`,
  // Solid 2 holds a signal write until it flushes, so every read within one
  // tick shows the state the last flush committed; the flush is where the
  // binding's state changes. Reads are judged there, not right after a
  // synchronous step (decision by Kyle Mathews, 2026-12-17).
  synchronousReads: false,
  // Solid 2 holds every write of a synchronous run until it flushes, so the
  // run is one framework update.
  batch: (update) => update(),
  rejectedInputReads: `last snapshot`,
  // A component body reads the hook before Solid runs the binding's first
  // effects; the setup read takes that cut.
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
  wrapSnapshotValue: <T extends object>(value: T) =>
    createStore(value as Record<PropertyKey, unknown>)[0] as T,
  mount,
  mountControllable,
  mountControllableUnread(build, initial, opts) {
    unrecorded = true
    return mountControllable(build, initial, opts)
  },
  mountCollection,
  mountConfig,
  mountDisabled,
  // Reading the accessor of a query whose first load failed, or whose
  // Collection crashed before it was ever ready, throws an Error for an
  // <Errored> boundary to catch. That is Solid's error idiom, not a gap: the
  // status oracle accepts a throw from a data read at `error` or `crashed`.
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
