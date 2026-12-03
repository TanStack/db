import './node-web-locks-setup'
import { describe, expect, it, vi } from 'vitest'
import { createCollection, createLiveQueryCollection } from '@tanstack/db'
import {
  SQLiteConnectionClosedError,
  isPageHideAbortError,
  markPageHideAbortError,
  persistedCollectionOptions,
  toPersistedCollectionDurabilityError,
} from '../src'
import { BroadcastCollectionCoordinator } from '../src/broadcast-coordinator'
import { createNoopAdapter } from './persisted-support'
import type { PersistenceAdapter } from '../src'

function createCoordinatorAdapter(
  overrides: Partial<PersistenceAdapter> = {},
): PersistenceAdapter {
  let term = 0
  return {
    ...createNoopAdapter(),
    reserveLeadershipTerm: () =>
      Promise.resolve({
        latestTerm: ++term,
        latestSeq: 0,
        latestRowVersion: 0,
      }),
    ...overrides,
  }
}

describe(`pagehide abort classification and quiet shutdown`, () => {
  it(`detects branded pagehide aborts directly and through wrapped causes`, () => {
    const abortError = markPageHideAbortError(
      new DOMException(
        `The page is closing its SQLite connection`,
        `AbortError`,
      ),
    )
    const durabilityError = toPersistedCollectionDurabilityError(
      `todos`,
      abortError,
    )
    const closedAfterPageHide = markPageHideAbortError(
      new SQLiteConnectionClosedError(`Browser OPFS worker connection is closed`),
    )
    const aggregate = new AggregateError(
      [abortError, closedAfterPageHide],
      `batched failures`,
    )
    const mixedAggregate = new AggregateError(
      [abortError, new Error(`disk full`)],
      `mixed failures`,
    )
    const emptyAggregate = new AggregateError([], `empty failures`)
    const mixedAggregateWithPageHideCause = new AggregateError(
      [abortError, new Error(`disk full`)],
      `mixed failures with pagehide cause`,
      { cause: abortError },
    )
    const emptyAggregateWithPageHideCause = new AggregateError(
      [],
      `empty failures with pagehide cause`,
      { cause: abortError },
    )
    const pagehideAggregateWithNonPageHideCause = new AggregateError(
      [abortError, closedAfterPageHide],
      `pagehide aggregate with non-pagehide cause`,
      { cause: new Error(`unrelated`) },
    )

    const cyclic: { cause?: unknown } = {}
    cyclic.cause = cyclic

    expect(isPageHideAbortError(abortError)).toBe(true)
    expect(isPageHideAbortError(durabilityError)).toBe(true)
    expect(isPageHideAbortError(closedAfterPageHide)).toBe(true)
    expect(isPageHideAbortError(aggregate)).toBe(true)
    expect(
      isPageHideAbortError(
        toPersistedCollectionDurabilityError(`todos`, aggregate),
      ),
    ).toBe(true)
    expect(isPageHideAbortError(pagehideAggregateWithNonPageHideCause)).toBe(
      true,
    )
    expect(isPageHideAbortError(mixedAggregate)).toBe(false)
    expect(
      isPageHideAbortError(
        toPersistedCollectionDurabilityError(`todos`, mixedAggregate),
      ),
    ).toBe(false)
    expect(isPageHideAbortError(emptyAggregate)).toBe(false)
    expect(isPageHideAbortError(mixedAggregateWithPageHideCause)).toBe(false)
    expect(
      isPageHideAbortError(
        toPersistedCollectionDurabilityError(
          `todos`,
          mixedAggregateWithPageHideCause,
        ),
      ),
    ).toBe(false)
    expect(isPageHideAbortError(emptyAggregateWithPageHideCause)).toBe(false)
    expect(
      isPageHideAbortError(
        toPersistedCollectionDurabilityError(
          `todos`,
          emptyAggregateWithPageHideCause,
        ),
      ),
    ).toBe(false)
    expect(isPageHideAbortError(cyclic)).toBe(false)
    expect(isPageHideAbortError(new Error(`disk full`))).toBe(false)
    expect(
      isPageHideAbortError(
        new SQLiteConnectionClosedError(`Browser OPFS worker connection is closed`),
      ),
    ).toBe(false)
    expect(isPageHideAbortError(null)).toBe(false)
  })

  it(`does not crash ready or loading collections on a pagehide abort`, async () => {
    type TodoRow = { id: string; title: string }
    const pagehideError = markPageHideAbortError(
      new DOMException(
        `The page is closing its SQLite connection`,
        `AbortError`,
      ),
    )
    let failWritesWithPageHide = false
    const adapter: PersistenceAdapter = {
      ...createNoopAdapter(),
      applyCommittedTx: async () => {
        if (failWritesWithPageHide) {
          throw pagehideError
        }
      },
    }

    let syncFns:
      | {
          begin: () => void
          write: (msg: { type: `insert`; value: TodoRow }) => void
          commit: () => unknown
        }
      | undefined

    const consoleError = vi.spyOn(console, `error`).mockImplementation(() => {})
    try {
      const todos = createCollection(
        persistedCollectionOptions<TodoRow, string>({
          id: `core-pagehide-todos`,
          getKey: (row) => row.id,
          persistence: { adapter },
          sync: {
            sync: (params) => {
              syncFns = {
                begin: params.begin,
                write: params.write,
                commit: params.commit,
              }
              params.markReady()
              return () => {}
            },
          },
        }),
      )
      const query = createLiveQueryCollection((q) =>
        q.from({ todo: todos }),
      )

      await todos.stateWhenReady()
      await query.stateWhenReady()

      failWritesWithPageHide = true
      syncFns!.begin()
      syncFns!.write({
        type: `insert`,
        value: { id: `1`, title: `Row aborted on unload` },
      })
      const writeError = await Promise.resolve(syncFns!.commit()).catch(
        (error) => error,
      )

      expect(isPageHideAbortError(writeError)).toBe(true)
      expect(todos.status).toBe(`ready`)
      expect(query.status).toBe(`ready`)
      expect(consoleError).not.toHaveBeenCalled()

      await query.cleanup()
      await todos.cleanup()
    } finally {
      consoleError.mockRestore()
    }
  })

  it(`does not crash loading collections on a pagehide abort during startup`, async () => {
    type TodoRow = { id: string; title: string }
    const pagehideError = markPageHideAbortError(
      new DOMException(
        `The page is closing its SQLite connection`,
        `AbortError`,
      ),
    )
    const adapter: PersistenceAdapter = {
      ...createNoopAdapter(),
      loadSubset: async () => {
        throw pagehideError
      },
    }

    const consoleError = vi.spyOn(console, `error`).mockImplementation(() => {})
    try {
      const todos = createCollection(
        persistedCollectionOptions<TodoRow, string>({
          id: `core-pagehide-loading`,
          getKey: (row) => row.id,
          persistence: { adapter },
        }),
      )
      const query = createLiveQueryCollection((q) =>
        q.from({ todo: todos }),
      )
      const subscription = query.subscribeChanges(() => {})

      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()

      expect(todos.status).not.toBe(`crashed`)
      expect(todos.status).not.toBe(`error`)
      expect(query.status).not.toBe(`crashed`)
      expect(consoleError).not.toHaveBeenCalled()

      subscription.unsubscribe()
      await query.cleanup()
      await todos.cleanup()
    } finally {
      consoleError.mockRestore()
    }
  })

  it(`does not hide a subsequent non-pagehide failure after a quiet pagehide abort`, async () => {
    type TodoRow = { id: string; title: string }
    let nextFailure: Error | null = null
    const adapter: PersistenceAdapter = {
      ...createNoopAdapter(),
      applyCommittedTx: async () => {
        if (nextFailure) {
          throw nextFailure
        }
      },
    }

    let syncFns:
      | {
          begin: () => void
          write: (msg: { type: `insert`; value: TodoRow }) => void
          commit: () => unknown
        }
      | undefined

    const consoleError = vi.spyOn(console, `error`).mockImplementation(() => {})
    try {
      const todos = createCollection(
        persistedCollectionOptions<TodoRow, string>({
          id: `core-pagehide-then-real-failure`,
          getKey: (row) => row.id,
          persistence: { adapter },
          sync: {
            sync: (params) => {
              syncFns = {
                begin: params.begin,
                write: params.write,
                commit: params.commit,
              }
              params.markReady()
              return () => {}
            },
          },
        }),
      )

      await todos.stateWhenReady()

      nextFailure = markPageHideAbortError(
        new DOMException(
          `The page is closing its SQLite connection`,
          `AbortError`,
        ),
      )
      syncFns!.begin()
      syncFns!.write({
        type: `insert`,
        value: { id: `1`, title: `Pagehide abort` },
      })
      const firstError = await Promise.resolve(syncFns!.commit()).catch(
        (error) => error,
      )
      expect(isPageHideAbortError(firstError)).toBe(true)
      expect(todos.status).toBe(`ready`)

      nextFailure = new Error(`disk full`)
      syncFns!.begin()
      syncFns!.write({
        type: `insert`,
        value: { id: `2`, title: `Real failure` },
      })
      const secondError = await Promise.resolve(syncFns!.commit()).catch(
        (error) => error,
      )
      expect(isPageHideAbortError(secondError)).toBe(false)
      expect(String(secondError)).toContain(`disk full`)
      expect(todos.status).toBe(`crashed`)

      await todos.cleanup()
    } finally {
      consoleError.mockRestore()
    }
  })

  it(`suppresses pagehide reportError calls without dropping mixed aggregates`, async () => {
    type TodoRow = { id: string; title: string }
    const pagehideError = markPageHideAbortError(
      new DOMException(
        `The page is closing its SQLite connection`,
        `AbortError`,
      ),
    )
    const mixedAggregate = new AggregateError(
      [pagehideError, new Error(`disk full`)],
      `mixed report failures`,
    )
    const reportedErrors: Array<unknown> = []
    let reportErrorFn: ((error: unknown) => void) | undefined

    const options = persistedCollectionOptions<TodoRow, string>({
      id: `core-pagehide-report-error`,
      getKey: (row) => row.id,
      persistence: { adapter: createNoopAdapter() },
      sync: {
        sync: (params) => {
          reportErrorFn = params.reportError
          params.markReady()
          return () => {}
        },
      },
    })

    const originalSync = options.sync.sync
    const collection = createCollection({
      ...options,
      sync: {
        ...options.sync,
        sync: (params) =>
          originalSync({
            ...params,
            reportError: (error) => {
              reportedErrors.push(error)
              params.reportError(error)
            },
          }),
      },
    })

    await collection.stateWhenReady()

    reportErrorFn!(pagehideError)
    reportErrorFn!(mixedAggregate)

    await vi.waitFor(() => {
      expect(reportedErrors).toEqual([mixedAggregate])
    })
    await collection.cleanup()
  })

  it(`keeps leader pagehide aborts quiet while surfacing durability failure to surviving followers`, async () => {
    type TodoRow = { id: string; title: string }
    const dbName = `pagehide-coord-${Date.now()}-${Math.random()}`
    const collectionId = `core-pagehide-coord-todos`
    const pagehideError = markPageHideAbortError(
      new DOMException(
        `The page is closing its SQLite connection`,
        `AbortError`,
      ),
    )

    let failLeaderWrites = false
    const leaderAdapter = createCoordinatorAdapter({
      applyCommittedTx: async () => {
        if (failLeaderWrites) {
          throw pagehideError
        }
      },
    })
    const followerAdapter = createCoordinatorAdapter()
    const leaderCoordinator = new BroadcastCollectionCoordinator({
      dbName,
      adapter: leaderAdapter,
      coordinatorName: `TestLeaderCoordinator`,
    })
    const followerCoordinator = new BroadcastCollectionCoordinator({
      dbName,
      adapter: followerAdapter,
      coordinatorName: `TestFollowerCoordinator`,
    })

    let leaderSync:
      | {
          begin: () => void
          write: (msg: { type: `insert`; value: TodoRow }) => void
          commit: () => unknown
        }
      | undefined
    let followerSync:
      | {
          begin: () => void
          write: (msg: { type: `insert`; value: TodoRow }) => void
          commit: () => unknown
        }
      | undefined

    const consoleError = vi.spyOn(console, `error`).mockImplementation(() => {})
    try {
      const leaderCollection = createCollection(
        persistedCollectionOptions<TodoRow, string>({
          id: collectionId,
          getKey: (row) => row.id,
          persistence: {
            adapter: leaderAdapter,
            coordinator: leaderCoordinator,
          },
          sync: {
            sync: (params) => {
              leaderSync = {
                begin: params.begin,
                write: params.write,
                commit: params.commit,
              }
              params.markReady()
              return () => {}
            },
          },
        }),
      )
      await leaderCollection.stateWhenReady()

      const followerCollection = createCollection(
        persistedCollectionOptions<TodoRow, string>({
          id: collectionId,
          getKey: (row) => row.id,
          syncMode: `on-demand`,
          persistence: {
            adapter: followerAdapter,
            coordinator: followerCoordinator,
          },
          sync: {
            sync: (params) => {
              followerSync = {
                begin: params.begin,
                write: params.write,
                commit: params.commit,
              }
              params.markReady()
              return {
                cleanup: () => {},
                loadSubset: async () => {},
              }
            },
          },
        }),
      )
      await followerCollection.stateWhenReady()

      failLeaderWrites = true

      leaderSync!.begin()
      leaderSync!.write({
        type: `insert`,
        value: { id: `leader-1`, title: `Leader write during pagehide` },
      })
      const leaderError = await Promise.resolve(leaderSync!.commit()).catch(
        (error) => error,
      )
      expect(isPageHideAbortError(leaderError)).toBe(true)
      expect(leaderCollection.status).toBe(`ready`)
      expect(consoleError).not.toHaveBeenCalled()

      followerSync!.begin()
      followerSync!.write({
        type: `insert`,
        value: { id: `follower-1`, title: `Follower write when leader unloads` },
      })
      const followerError = await Promise.resolve(followerSync!.commit()).catch(
        (error) => error,
      )
      expect(isPageHideAbortError(followerError)).toBe(false)
      expect(followerCollection.status).toBe(`crashed`)

      const hydrationError = await Promise.resolve(
        followerCollection._sync.loadSubset({ limit: 1 }),
      ).catch((error) => error)
      expect(isPageHideAbortError(hydrationError)).toBe(false)
      expect(hydrationError).toBeInstanceOf(Error)
      expect(followerCollection.status).toBe(`crashed`)

      await followerCollection.cleanup()
      await leaderCollection.cleanup()
    } finally {
      followerCoordinator.dispose()
      leaderCoordinator.dispose()
      consoleError.mockRestore()
    }
  })
})
