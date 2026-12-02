import { Component, Suspense } from 'react'
import { act, render, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import {
  DbClient,
  createCollection,
  createLiveQueryCollection,
  getStableValueHash,
} from '@tanstack/db'
import { DbProvider } from '../src/DbProvider'
import {
  SuspenseBinding,
  useLiveSuspenseQuery,
} from '../src/useLiveSuspenseQuery'
import type { ReactNode } from 'react'

type Person = { id: string }

class Boundary extends Component<
  { children: ReactNode },
  { error: unknown; failed: boolean }
> {
  state = { error: undefined as unknown, failed: false }
  static getDerivedStateFromError(error: unknown) {
    return { error, failed: true }
  }
  render() {
    return this.state.failed ? (
      <div>Failed: {String(this.state.error)}</div>
    ) : (
      this.props.children
    )
  }
}

function setup(id: string) {
  const source = createCollection<Person>({
    id: `${id}-source`,
    getKey: (row) => row.id,
    sync: { sync: () => ({}) },
  })
  // This source has no persisted restore. A client request failure must reach
  // the boundary; the tests below check retry and client isolation for it.
  const query = createLiveQueryCollection((q) => q.from({ person: source }))
  const client = new DbClient()
  const hash = getStableValueHash([`collection`, query.id], `queryKey`)
  const pendingNetwork = new Promise<void>(() => {})
  const preload = vi.spyOn(query, `preload`).mockReturnValue(pendingNetwork)
  const consoleError = vi.spyOn(console, `error`).mockImplementation(() => {})
  function View() {
    useLiveSuspenseQuery(query)
    return <div>Ready</div>
  }
  function tree(key: number) {
    return (
      <DbProvider client={client}>
        <Boundary key={key}>
          <Suspense fallback={<div>Loading</div>}>
            <View />
          </Suspense>
        </Boundary>
      </DbProvider>
    )
  }
  async function cleanup() {
    consoleError.mockRestore()
    preload.mockRestore()
    await query.cleanup()
    await source.cleanup()
  }
  return { query, client, hash, preload, tree, cleanup }
}

describe(`useLiveSuspenseQuery preload recovery`, () => {
  it.each([
    { name: `Error`, failure: new Error(`first stream failed`) },
    { name: `undefined`, failure: undefined },
  ])(
    `joins a replacement client query after a $name rejection`,
    async ({ name, failure }) => {
      const fixture = setup(`review-retry-${name}`)
      let rejectFirst!: (error: unknown) => void
      const first = new Promise<{ rows: Array<never> }>((_, reject) => {
        rejectFirst = reject
      })
      void fixture.client
        ._registerLiveQuery(fixture.hash, first)
        .catch(() => {})
      const view = render(fixture.tree(0))
      try {
        expect(view.getByText(`Loading`)).toBeTruthy()
        await act(async () => {
          rejectFirst(failure)
          await first.catch(() => {})
        })
        await waitFor(() =>
          expect(view.getByText(`Failed: ${String(failure)}`)).toBeTruthy(),
        )
        expect(fixture.client._getLiveQuery(fixture.hash)?.status).toBe(`error`)

        let resolveSecond!: (value: { rows: Array<never> }) => void
        const second = new Promise<{ rows: Array<never> }>((resolve) => {
          resolveSecond = resolve
        })
        void fixture.client
          ._registerLiveQuery(fixture.hash, second)
          .catch(() => {})
        expect(fixture.client._getLiveQuery(fixture.hash)?.status).toBe(
          `pending`,
        )
        view.rerender(fixture.tree(1))
        expect(view.getByText(`Loading`)).toBeTruthy()
        await act(() => resolveSecond({ rows: [] }))
        await waitFor(() => expect(view.getByText(`Ready`)).toBeTruthy())
      } finally {
        view.unmount()
        await fixture.cleanup()
      }
    },
  )

  it(`does not replace a newer client error with an old rejection`, async () => {
    const fixture = setup(`newer-client-error`)
    let rejectOld!: (error: unknown) => void
    const old = new Promise<{ rows: Array<never> }>((_, reject) => {
      rejectOld = reject
    })
    void fixture.client._registerLiveQuery(fixture.hash, old).catch(() => {})
    let rejectNew!: (error: unknown) => void
    const newer = new Promise<{ rows: Array<never> }>((_, reject) => {
      rejectNew = reject
    })
    void old.catch(() => {
      void fixture.client
        ._registerLiveQuery(fixture.hash, newer)
        .catch(() => {})
    })
    const view = render(fixture.tree(0))
    try {
      expect(view.getByText(`Loading`)).toBeTruthy()
      await act(async () => {
        rejectOld(new Error(`old request failed`))
        await old.catch(() => {})
      })
      expect(fixture.client._getLiveQuery(fixture.hash)?.status).toBe(`pending`)
      expect(view.getByText(`Loading`)).toBeTruthy()
      await act(async () => {
        rejectNew(new Error(`new request failed`))
        await newer.catch(() => {})
      })
      await waitFor(() =>
        expect(
          view.getByText(/Failed: Error: new request failed/),
        ).toBeTruthy(),
      )
    } finally {
      view.unmount()
      await fixture.cleanup()
    }
  })

  it(`ignores an old client rejection after Collection cleanup and restart`, async () => {
    const fixture = setup(`review-stale`)
    let rejectOld!: (error: unknown) => void
    const old = new Promise<{ rows: Array<never> }>((_, reject) => {
      rejectOld = reject
    })
    void fixture.client._registerLiveQuery(fixture.hash, old).catch(() => {})
    const firstView = render(fixture.tree(0))
    try {
      expect(firstView.getByText(`Loading`)).toBeTruthy()
      firstView.unmount()
      await fixture.query.cleanup()
      fixture.query.startSyncImmediate()
      expect(fixture.query.status).toBe(`loading`)

      await act(async () => {
        rejectOld(new Error(`obsolete stream failed`))
        await old.catch(() => {})
      })
      await fixture.client._registerLiveQuery(
        fixture.hash,
        Promise.resolve({ rows: [] }),
      )
      expect(fixture.client._getLiveQuery(fixture.hash)?.status).toBe(`success`)
      const secondView = render(fixture.tree(1))
      try {
        await waitFor(() => expect(secondView.getByText(`Ready`)).toBeTruthy())
      } finally {
        secondView.unmount()
      }
    } finally {
      firstView.unmount()
      await fixture.cleanup()
    }
  })

  it(`ignores an old preload rejection after Collection cleanup and restart`, async () => {
    const fixture = setup(`review-stale-preload`)
    let rejectOld!: (error: unknown) => void
    const old = new Promise<void>((_, reject) => {
      rejectOld = reject
    })
    fixture.preload.mockReturnValueOnce(old)
    const firstView = render(fixture.tree(0))
    try {
      expect(firstView.getByText(`Loading`)).toBeTruthy()
      firstView.unmount()
      await fixture.query.cleanup()
      fixture.query.startSyncImmediate()
      expect(fixture.query.status).toBe(`loading`)

      fixture.preload.mockResolvedValue(undefined)
      await act(() => rejectOld(new Error(`obsolete preload failed`)))
      const secondView = render(fixture.tree(1))
      try {
        expect(secondView.getByText(`Loading`)).toBeTruthy()
        await fixture.client._registerLiveQuery(
          fixture.hash,
          Promise.resolve({ rows: [] }),
        )
        await waitFor(() => expect(secondView.getByText(`Ready`)).toBeTruthy())
      } finally {
        secondView.unmount()
      }
    } finally {
      firstView.unmount()
      await fixture.cleanup()
    }
  })
})

describe(`SuspenseBinding synchronous terminal status during compile()`, () => {
  it(`immediately releases a collection that is already cleaned-up when compile() returns`, async () => {
    const source = createCollection<Person>({
      id: `sync-cleaned-up-source`,
      getKey: (row) => row.id,
      sync: { sync: () => ({}) },
    })
    const stale = createLiveQueryCollection((q) => q.from({ person: source }))
    await stale.cleanup()
    expect(stale.status).toBe(`cleaned-up`)

    const fresh = createLiveQueryCollection((q) => q.from({ person: source }))
    const client = new DbClient()
    const hash = getStableValueHash([`sync-cleaned-up`], `queryKey`)
    const input = { query: (q: any) => q.from({ person: source }) }

    const asSuspense = (
      collection: unknown,
    ): NonNullable<ReturnType<SuspenseBinding[`resolve`]>> =>
      collection as NonNullable<ReturnType<SuspenseBinding[`resolve`]>>

    const firstBinding = new SuspenseBinding()
    const resolvedFirst = firstBinding.resolve(input, hash, client, () =>
      asSuspense(stale),
    )
    expect(resolvedFirst).toBe(stale)

    // Because stale was already cleaned-up, it must not stay pinned in the cache
    const secondBinding = new SuspenseBinding()
    const resolvedSecond = secondBinding.resolve(input, hash, client, () =>
      asSuspense(fresh),
    )
    expect(resolvedSecond).toBe(fresh)

    secondBinding.claim()?.()
    await fresh.cleanup()
    await source.cleanup()
    await client.cleanup()
  })

  it.each([`error`, `crashed`] as const)(
    `preserves a synchronous %s collection for same-turn retry and releases it after the turn`,
    async (mode) => {
      const source = createCollection<Person>({
        id: `sync-${mode}-source`,
        getKey: (row) => row.id,
        syncMode: `eager`,
        sync: {
          sync: (params) => {
            if (mode === `crashed`) throw new Error(`sync boom`)
            params.fail(new Error(`sync fail`))
            return {}
          },
        },
      })
      try {
        source.startSyncImmediate()
      } catch {
        // Expected when mode === crashed
      }
      const failed = createLiveQueryCollection({
        query: (q) => q.from({ person: source }),
        startSync: true,
      })
      expect(failed.status).toBe(mode)

      const fresh = createLiveQueryCollection((q) => q.from({ person: source }))
      const client = new DbClient()
      const hash = getStableValueHash([`sync-${mode}`], `queryKey`)
      const input = { query: (q: any) => q.from({ person: source }) }

      const asSuspense = (
        collection: unknown,
      ): NonNullable<ReturnType<SuspenseBinding[`resolve`]>> =>
        collection as NonNullable<ReturnType<SuspenseBinding[`resolve`]>>

      const firstBinding = new SuspenseBinding()
      expect(
        firstBinding.resolve(input, hash, client, () => asSuspense(failed)),
      ).toBe(failed)

      // Same-turn immediate retry still sees the cached failed collection
      const immediateRetry = new SuspenseBinding()
      expect(
        immediateRetry.resolve(input, hash, client, () => asSuspense(fresh)),
      ).toBe(failed)

      // After the current turn, the failed entry is released and a retry compiles fresh
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      const nextTurnRetry = new SuspenseBinding()
      expect(
        nextTurnRetry.resolve(input, hash, client, () => asSuspense(fresh)),
      ).toBe(fresh)

      nextTurnRetry.claim()?.()
      await failed.cleanup()
      await fresh.cleanup()
      await source.cleanup()
      await client.cleanup()
    },
  )
})
