/**
 * React's pre-commit cut for `useLiveInfiniteQuery`.
 *
 * This oracle owns `useLiveInfiniteQuery` at React's pre-commit cut, checked
 * on provider request counts and on each committed result against
 * `useLiveQuery` under the same history. It owns
 * `src/useLiveInfiniteQuery.ts#useLiveInfiniteQuery` and
 * `src/useLiveQuery.ts#useLiveQuery`.
 *
 * ```ts
 * useLiveInfiniteQuery(query, { pageSize })  // → starts no acquisition on an on-demand source, when its render never commits
 *                                            // → requests the first window once, after commit, with a loading first commit, under StrictMode
 *                                            // → first commits the same ready rows as useLiveQuery, for a synchronous source
 * ```
 *
 * React can render a component without committing it: a Suspense render that
 * throws, a StrictMode double render, or a retry after an earlier attempt was
 * discarded. The shared infinite-query suite cannot express that cut, because
 * Vue's setup is its commit. These laws belong to the React driver:
 *
 * - A live-query Collection starts no provider work before it has a
 *   subscriber or a preload. A render that never commits therefore starts no
 *   acquisition attempt on an on-demand source, whether a query callback or a
 *   supplied collection reads it, directly or through a live-query Collection.
 *   A StrictMode double render requests the first window once, after commit,
 *   and its first commit is a loading, unpublished window. The hook matches
 *   useLiveQuery under the same history in every case.
 * - When GC has reclaimed an abandoned render's collection, the retry's first
 *   commit is the ready first page, after a fresh mount and after a mounted
 *   component's suspended update.
 * - The hook agrees with `useLiveQuery`: for the same synchronous source, both
 *   commit the same ready rows first.
 * - A collection kept from an abandoned render is reused only while it can
 *   still serve the query. When its source restarts after cleanup, that
 *   collection is in terminal error, so selecting its query again shows the
 *   restarted source's rows, ready, as useLiveQuery does.
 * - A mounted replacement whose synchronous startup throws delivers that error
 *   to the error boundary, as useLiveQuery does. React retries the render; a
 *   retry that reused the failed render's collection would commit
 *   `status: error` instead.
 *
 * Expectations come from the source rows, page size, request counts, and
 * useLiveQuery under the same history, never from the hook's controller state.
 */
import { StrictMode, Suspense, useLayoutEffect } from 'react'
import { act, render, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect } from 'vitest'
import {
  BTreeIndex,
  createCollection,
  createLiveQueryCollection,
} from '@tanstack/db'
import { makeInfiniteOnDemandSource } from '../../db/tests/conformance/infinite-on-demand'
import { oracleProperty } from '../../db/tests/oracle-property'
import {
  forwardAssertionJudgment,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../../db/tests/oracle-assertion-adapter'
import { useLiveInfiniteQuery } from '../src/useLiveInfiniteQuery'
import { useLiveQuery } from '../src/useLiveQuery'
import {
  PAGE_SIZE,
  cleanups,
  makeSyncSource,
  nextSequence,
  rows,
} from './infinite-query-render-cuts-support'
import type { Row } from './infinite-query-render-cuts-support'
import type { ReactNode } from 'react'

// Unmount hooks before cleaning up the sources they read.
async function runCleanups(): Promise<void> {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
}

afterEach(runCleanups)

// Each history drains its own cleanups, so a property test that runs several
// histories in turn, such as the determinism test, unmounts each history's
// hooks and sources before the next one starts.
async function withHistoryCleanups(run: () => Promise<void>): Promise<void> {
  try {
    await run()
  } finally {
    await runCleanups()
  }
}

const RENDER_CUTS_LAW = `React infinite-query pre-commit cut`

type HookName = `live` | `infinite`
type InputForm = `query` | `supplied`

// Counts source acquisitions. The load never settles, so only the request
// itself is observed. A wrapped source sits behind a live-query Collection,
// which does not copy its source's sync mode.
function makeCountingOnDemandSource(wrapped: boolean) {
  let loads = 0
  const source = createCollection<Row>({
    id: `infinite-render-cuts-remote-${nextSequence()}`,
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    autoIndex: `eager`,
    defaultIndexType: BTreeIndex,
    sync: {
      sync: ({ markReady }) => {
        markReady()
        return {
          loadSubset: () => {
            loads++
            return new Promise<void>(() => {})
          },
        }
      },
    },
  })
  cleanups.push(() => source.cleanup())
  if (!wrapped) return { target: source as any, loads: () => loads }
  const intermediate = createLiveQueryCollection({
    query: (q) =>
      q.from({ row: source }).orderBy(({ row }) => row.rank, `desc`),
    startSync: false,
    gcTime: 1,
  })
  cleanups.push(() => intermediate.cleanup())
  return { target: intermediate as any, loads: () => loads }
}

// The same read through either hook. A query callback asks useLiveQuery for
// the infinite hook's first window, so both build the same physical query.
function useHookUnderTest(hook: HookName, form: InputForm, target: any) {
  if (form === `supplied`) {
    return hook === `live`
      ? useLiveQuery(target)
      : useLiveInfiniteQuery(target, { pageSize: PAGE_SIZE })
  }
  return hook === `live`
    ? useLiveQuery((q: any) =>
        q
          .from({ items: target })
          .orderBy(({ items }: any) => items.rank, `desc`)
          .limit(PAGE_SIZE + 1),
      )
    : useLiveInfiniteQuery(
        (q: any) =>
          q
            .from({ items: target })
            .orderBy(({ items }: any) => items.rank, `desc`),
        { pageSize: PAGE_SIZE },
      )
}

async function acquisitionsForAbandonedRender(
  hook: HookName,
  form: InputForm,
  wrapped: boolean,
): Promise<number> {
  const { target, loads } = makeCountingOnDemandSource(wrapped)
  const never = new Promise<void>(() => {})
  function Abandoned(): ReactNode {
    useHookUnderTest(hook, form, target)
    throw never
  }
  const view = render(
    <Suspense fallback={null}>
      <Abandoned />
    </Suspense>,
  )
  cleanups.push(() => view.unmount())
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  return loads()
}

async function firstWindowLoadsForStrictMount(hook: HookName) {
  const source = makeInfiniteOnDemandSource(
    { createCollection, BTreeIndex },
    rows(8),
  )
  cleanups.push(() => source.collection.cleanup())
  const commits: Array<{ status: string; ids: Array<string> }> = []
  const hook_ = renderHook(
    () => {
      const result: any = useHookUnderTest(hook, `query`, source.collection)
      useLayoutEffect(() => {
        commits.push({
          status: result.status,
          ids: result.data.slice(0, PAGE_SIZE).map((row: Row) => row.id),
        })
      })
      return result
    },
    { wrapper: StrictMode },
  )
  cleanups.push(() => hook_.unmount())
  await waitFor(() => expect(commits.length).toBeGreaterThan(0))
  return {
    loads: source.calls.filter((call) => call.limit === PAGE_SIZE + 1).length,
    firstCommit: commits[0],
  }
}

// The law: a render that never commits starts no acquisition, and the infinite
// hook starts the same acquisitions as useLiveQuery under the same history.
async function checkAbandonedRenderAcquisitions(
  form: InputForm,
  wrapped: boolean,
): Promise<void> {
  const reference = await acquisitionsForAbandonedRender(`live`, form, wrapped)
  expect(reference).toBe(0)
  expect(await acquisitionsForAbandonedRender(`infinite`, form, wrapped)).toBe(
    reference,
  )
}

async function checkStrictModeFirstWindow(): Promise<void> {
  const reference = await firstWindowLoadsForStrictMount(`live`)
  // No provider work before commit: the on-demand window is unpublished.
  expect(reference.firstCommit).toEqual({ status: `loading`, ids: [] })
  // React 19 keeps refs across the double render, so both hooks request the
  // first window once, after commit. React 18 does not; see the coverage map.
  expect(reference.loads).toBe(1)
  expect(await firstWindowLoadsForStrictMount(`infinite`)).toEqual(reference)
}

type OnDemandHistory =
  | { law: `abandoned render`; form: InputForm; wrapped: boolean }
  | { law: `StrictMode double render` }

function runOnDemandHistory(history: OnDemandHistory): Promise<void> {
  return history.law === `abandoned render`
    ? checkAbandonedRenderAcquisitions(history.form, history.wrapped)
    : checkStrictModeFirstWindow()
}

describe(`on-demand sources match useLiveQuery`, () => {
  oracleProperty({
    id: `react.infinite-query-render-cuts.on-demand`,
    law: {
      statement: `A render that never commits starts no acquisition attempt on an on-demand source, and a StrictMode double render requests the first window once after commit with a loading first commit, as useLiveQuery does.`,
      authority: `The pre-commit cut laws documented above; useLiveQuery under the same history is the reference.`,
      limits: `Query-callback, wrapped and supplied on-demand reads, and one StrictMode mount, under React 19; React 18 ref retention is recorded in the coverage map.`,
    },
    owns: [
      `src/useLiveInfiniteQuery.ts#useLiveInfiniteQuery`,
      `src/useLiveQuery.ts#useLiveQuery`,
    ],
    histories: [
      { law: `abandoned render`, form: `query`, wrapped: false },
      { law: `abandoned render`, form: `query`, wrapped: true },
      { law: `abandoned render`, form: `supplied`, wrapped: true },
      { law: `StrictMode double render` },
    ] satisfies Array<OnDemandHistory>,
    label: (history: OnDemandHistory) =>
      history.law === `abandoned render`
        ? `starts no acquisition attempt for a render that never commits, as useLiveQuery does ({ form: '${history.form}', wrapped: ${history.wrapped} })`
        : `requests the first window and commits the first value as useLiveQuery does across a StrictMode double render`,
    resolve: (history: OnDemandHistory) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(RENDER_CUTS_LAW, plan, observe, () =>
        withHistoryCleanups(() => runOnDemandHistory(plan.history)),
      ),
    check: forwardAssertionJudgment,
  })
})

// The law: with a synchronous source, the first commit is ready and shows every
// row in source order. This model gives that commit for `count` rows.
function expectedReadyFirstCommit(count: number): {
  status: string
  ids: Array<string>
} {
  return { status: `ready`, ids: rows(count).map((row) => row.id) }
}

async function checkSyncFirstCommitAgreement(): Promise<void> {
  const source = makeSyncSource(10)
  const firstCommit = (
    useResult: () => { status: string; data: Array<Row> },
  ) => {
    const commits: Array<{ status: string; ids: Array<string> }> = []
    const hook = renderHook(() => {
      const result = useResult()
      useLayoutEffect(() => {
        commits.push({
          status: result.status,
          ids: result.data.map((row) => row.id),
        })
      })
      return result
    })
    cleanups.push(() => hook.unmount())
    return commits
  }

  const live = firstCommit(() =>
    useLiveQuery((q) =>
      q.from({ row: source }).orderBy(({ row }) => row.rank, `desc`),
    ),
  )
  const infinite = firstCommit(() =>
    useLiveInfiniteQuery(
      (q) => q.from({ row: source }).orderBy(({ row }) => row.rank, `desc`),
      { pageSize: 20 },
    ),
  )
  await waitFor(() => expect(infinite.length).toBeGreaterThan(0))

  const expected = expectedReadyFirstCommit(10)
  expect(live[0]).toEqual(expected)
  expect(infinite[0]).toEqual(expected)
}

describe(`agreement with useLiveQuery`, () => {
  oracleProperty({
    id: `react.infinite-query-render-cuts.sync-agreement`,
    law: {
      statement: `For the same synchronous source, useLiveInfiniteQuery and useLiveQuery commit the same ready rows first, in source order.`,
      authority: `The agreement law documented above; expectedReadyFirstCommit.`,
      limits: `One ten-row synchronous source and one mount of each hook.`,
    },
    owns: [
      `src/useLiveInfiniteQuery.ts#useLiveInfiniteQuery`,
      `src/useLiveQuery.ts#useLiveQuery`,
    ],
    histories: [{ source: `synchronous` }],
    label: () =>
      `commits the same ready rows first as useLiveQuery for a synchronous source`,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(RENDER_CUTS_LAW, plan, observe, () =>
        withHistoryCleanups(checkSyncFirstCommitAgreement),
      ),
    check: forwardAssertionJudgment,
  })
})
