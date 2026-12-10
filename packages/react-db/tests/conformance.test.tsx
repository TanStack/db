/**
 * React run of the shared live-query conformance suite: the ordinary
 * scenarios that have not moved into conformance oracles yet, and React's
 * first-commit publication examples. The driver lives in
 * conformance-driver.tsx; conformance-oracle.test.tsx registers the
 * conformance oracles with the same drivers.
 *
 * All registered scenarios must pass; the driver has no whole-test waivers.
 */
import { renderHook } from '@testing-library/react'
import { useLayoutEffect } from 'react'
import { createCollection } from '@tanstack/db'
import { expect, it } from 'vitest'
import { mockSyncCollectionOptions } from '../../db/tests/utils'
import { useLiveQuery } from '../src/useLiveQuery'
import { runSuite } from '../../db/tests/conformance/suite'
import {
  makeHandle,
  reactDependencyListDriver,
  reactDriver,
} from './conformance-driver'
import type { ConformanceResult } from '../../db/tests/conformance/contract'

let sourceSeq = 0

// The first-commit examples read their own row fields, so their source keeps
// its row type.
function makeSource<T extends { id: string }>(initialData: ReadonlyArray<T>) {
  return {
    collection: createCollection(
      mockSyncCollectionOptions<T>({
        id: `conformance-react-${sourceSeq++}`,
        getKey: (r) => r.id,
        initialData: [...initialData],
      }),
    ),
  }
}

runSuite(reactDriver)
runSuite(reactDependencyListDriver)
it(`publishes a synchronous ordered limit in the first layout commit`, async () => {
  const source = makeSource([
    { id: `1`, rank: 1 },
    { id: `2`, rank: 2 },
    { id: `3`, rank: 3 },
  ])
  const commits: Array<{ ids: Array<string>; status: string }> = []
  const hook = renderHook(() => {
    const result = useLiveQuery((q) =>
      q
        .from({ row: source.collection })
        .orderBy(({ row }) => row.rank)
        .limit(2),
    )
    useLayoutEffect(() => {
      commits.push({
        ids: result.data.map(({ id }) => id),
        status: result.status,
      })
    })
    return result
  })

  try {
    expect(commits[0]).toEqual({ ids: [`1`, `2`], status: `ready` })
  } finally {
    const liveQueryCollection = hook.result.current.collection
    hook.unmount()
    await liveQueryCollection.cleanup()
    await source.collection.cleanup()
  }
})

it(`publishes a synchronous full-source ordered limit in the first layout commit`, async () => {
  // A function filter makes the plan load its whole source; that initial load
  // shares the synchronous readiness cut with an ordinary ordered request.
  const source = makeSource([
    { id: `1`, rank: 1 },
    { id: `2`, rank: 2 },
    { id: `3`, rank: 3 },
  ])
  const commits: Array<{ ids: Array<string>; status: string }> = []
  const hook = renderHook(() => {
    const result = useLiveQuery({
      queryKey: [`full-source-ordered-limit`],
      query: (q) =>
        q
          .from({ row: source.collection })
          .fn.where(({ row }) => row.rank > 0)
          .orderBy(({ row }) => row.rank)
          .limit(2),
    })
    useLayoutEffect(() => {
      commits.push({
        ids: result.data.map(({ id }) => id),
        status: result.status,
      })
    })
    return result
  })

  try {
    expect(commits[0]).toEqual({ ids: [`1`, `2`], status: `ready` })
  } finally {
    const liveQueryCollection = hook.result.current.collection
    hook.unmount()
    await liveQueryCollection.cleanup()
    await source.collection.cleanup()
  }
})

it(`publishes a locale-string findOne fallback in the first layout commit`, async () => {
  // A locale string cannot form a provider cursor. Both acquisitions return
  // literal true from this eager source, so the first window is ready at the
  // initial render's layout commit.
  const source = createCollection(
    mockSyncCollectionOptions({
      id: `conformance-react-locale-fallback-${sourceSeq++}`,
      getKey: (row: { id: string; at: string }) => row.id,
      initialData: [
        { id: `1`, at: `2026-10-01` },
        { id: `2`, at: `2026-10-02` },
      ],
      autoIndex: `eager`,
      defaultStringCollation: { stringSort: `locale` },
    }),
  )
  const commits: Array<{ id: string | undefined; status: string }> = []
  const hook = renderHook(() => {
    const result = useLiveQuery((q) =>
      q
        .from({ row: source })
        .orderBy(({ row }) => row.at, `desc`)
        .findOne(),
    )
    useLayoutEffect(() => {
      commits.push({
        id: result.data?.id,
        status: result.status,
      })
    })
    return result
  })

  try {
    expect(commits[0]).toEqual({ id: `2`, status: `ready` })
  } finally {
    const liveQueryCollection = hook.result.current.collection
    hook.unmount()
    await liveQueryCollection.cleanup()
    await source.cleanup()
  }
})

it(`preserves raw result types through the actual driver reader`, () => {
  const raw: Record<string, unknown> = {
    data: [{ id: `a`, value: undefined }],
    state: new Map(),
    status: `disabled`,
    isReady: false,
    isLoadingError: false,
    isCrashed: false,
    isSyncError: false,
    isEnabled: false,
  }
  const hook = renderHook(() => raw)
  const handle = makeHandle(hook)
  try {
    const healthy = handle.current()
    expect(healthy.data).toBe(raw.data)
    expect(healthy.state).toBe(raw.state)
    expect(healthy.isReady).toBe(false)
    expect(healthy.isLoadingError).toBe(false)
    expect(healthy.isEnabled).toBe(false)
    for (const key of [`status`, `isReady`, `isLoadingError`, `isEnabled`]) {
      const original = raw[key]
      delete raw[key]
      expect(() => handle.current()).toThrowError(new RegExp(`raw ${key}`))
      for (const invalid of key === `status`
        ? [undefined, 0]
        : [undefined, 0, ``]) {
        raw[key] = invalid
        expect(() => handle.current()).toThrowError(new RegExp(`raw ${key}`))
      }
      raw[key] = original
      expect(handle.current()[key as keyof ConformanceResult]).toBe(original)
    }
  } finally {
    handle.unmount()
  }
})
