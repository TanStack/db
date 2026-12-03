import { describe, expect, it, vi } from 'vitest'
import { createCollection, createLiveQueryCollection } from '@tanstack/db'
import {
  SQLiteConnectionClosedError,
  isPageHideAbortError,
  markPageHideAbortError,
  persistedCollectionOptions,
  toPersistedCollectionDurabilityError,
} from '../src'
import type { PersistenceAdapter } from '../src'

import { createNoopAdapter } from './persisted-support'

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
    const aggregate = new AggregateError([abortError], `batched failures`)

    const cyclic: { cause?: unknown } = {}
    cyclic.cause = cyclic

    expect(isPageHideAbortError(abortError)).toBe(true)
    expect(isPageHideAbortError(durabilityError)).toBe(true)
    expect(isPageHideAbortError(closedAfterPageHide)).toBe(true)
    expect(isPageHideAbortError(aggregate)).toBe(true)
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
})
