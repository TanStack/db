/**
 * Scenario checks for the OPFS page lifecycle: open deadlines, abort during open,
 * and abort during option evaluation. `opfs-page-lifecycle-oracle.test.ts` owns
 * the lifecycle law and its generated histories; these tests check single timing
 * scenarios with hand-written expectations.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCollection, createLiveQueryCollection } from '@tanstack/db'
import {
  isPageHideAbortError,
  persistedCollectionOptions,
} from '@tanstack/db-sqlite-persistence-core'
import { openBrowserWASQLiteOPFSDatabase } from '../src/opfs-database'
import type { PersistenceAdapter } from '@tanstack/db-sqlite-persistence-core'
import {
  ControlledWorker,
  cleanupEnvironment,
  expectDisposed,
  installEnvironment,
  track,
} from './opfs-page-lifecycle-harness'
import type { Settlement } from './opfs-page-lifecycle-harness'

afterEach(async () => {
  await cleanupEnvironment()
  vi.useRealTimers()
})

describe(`OPFS page lifecycle oracle`, () => {
  it.each([
    { label: `default`, timeoutMs: undefined, deadline: 30_000 },
    { label: `overridden`, timeoutMs: 40, deadline: 40 },
    { label: `minimum positive`, timeoutMs: 1, deadline: 1 },
  ])(
    `terminates a silent worker at the $label open deadline`,
    async ({ timeoutMs, deadline }) => {
      vi.useFakeTimers()
      const page = installEnvironment({ heldResponseType: `init` })
      const settlements: Array<Settlement> = []
      const opened = track(
        `init`,
        openBrowserWASQLiteOPFSDatabase({
          databaseName: `oracle.sqlite`,
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
        }),
        () => `database`,
        settlements,
      )
      const worker = ControlledWorker.instances[0]!

      await Promise.resolve()
      expect(worker.heldResponseCount).toBe(1)
      await vi.advanceTimersByTimeAsync(deadline - 1)
      expect(settlements).toEqual([])
      await vi.advanceTimersByTimeAsync(1)
      expect(settlements).toEqual([
        {
          label: `init`,
          status: `rejected`,
          observation: {
            name: `TimeoutError`,
            message: `Opening browser OPFS database timed out after ${deadline} ms`,
          },
        },
      ])
      expect((await opened).settlement).toEqual(settlements[0])
      expectDisposed(page, worker)

      const terminalLedger = [...settlements]
      worker.releaseHeldResponses()
      await Promise.resolve()
      expect(settlements).toEqual(terminalLedger)
      expect(worker.terminationCalls).toBe(1)
    },
  )

  it(`aborts a pending open and ignores its late worker response`, async () => {
    vi.useFakeTimers()
    const page = installEnvironment({ heldResponseType: `init` })
    const controller = new AbortController()
    const reason = new DOMException(`App stopped opening`, `AbortError`)
    const settlements: Array<Settlement> = []
    const opened = track(
      `init`,
      openBrowserWASQLiteOPFSDatabase({
        databaseName: `oracle.sqlite`,
        timeoutMs: 40,
        signal: controller.signal,
      }),
      () => `database`,
      settlements,
    )
    const worker = ControlledWorker.instances[0]!
    await Promise.resolve()
    expect(worker.heldResponseCount).toBe(1)

    controller.abort(reason)
    expect((await opened).settlement).toEqual({
      label: `init`,
      status: `rejected`,
      observation: { name: `AbortError`, message: `App stopped opening` },
    })
    expectDisposed(page, worker)
    worker.releaseHeldResponses()
    await vi.advanceTimersByTimeAsync(40)
    expect(settlements).toHaveLength(1)
    expect(worker.terminationCalls).toBe(1)
  })

  it(`does not create a worker for an already-aborted open`, async () => {
    const page = installEnvironment({})
    const controller = new AbortController()
    const reason = new DOMException(`App stopped opening`, `AbortError`)
    controller.abort(reason)

    await expect(
      openBrowserWASQLiteOPFSDatabase({
        databaseName: `oracle.sqlite`,
        signal: controller.signal,
      }),
    ).rejects.toBe(reason)
    expect(ControlledWorker.instances).toEqual([])
    expect(page.listenerCount).toBe(0)
  })

  it(`observes an abort during synchronous option evaluation`, async () => {
    vi.useFakeTimers()
    const page = installEnvironment({ heldResponseType: `init` })
    const controller = new AbortController()
    const reason = new DOMException(`App stopped opening`, `AbortError`)
    const settlements: Array<Settlement> = []
    let vfsNameReads = 0
    const opened = track(
      `init`,
      openBrowserWASQLiteOPFSDatabase({
        databaseName: `oracle.sqlite`,
        timeoutMs: 0,
        signal: controller.signal,
        get vfsName() {
          vfsNameReads++
          controller.abort(reason)
          return `opfs`
        },
      }),
      () => `database`,
      settlements,
    )
    const worker = ControlledWorker.instances[0]!

    await vi.advanceTimersByTimeAsync(0)
    expect(vfsNameReads).toBe(1)
    expect(worker.requests.map((request) => request.type)).toEqual([`init`])
    expect(settlements).toEqual([
      {
        label: `init`,
        status: `rejected`,
        observation: { name: `AbortError`, message: `App stopped opening` },
      },
    ])
    expect((await opened).settlement).toEqual(settlements[0])
    expectDisposed(page, worker)

    worker.releaseHeldResponses()
    await vi.advanceTimersByTimeAsync(0)
    expect(settlements).toHaveLength(1)
  })

  it(`allows an explicit zero deadline while the worker remains silent`, async () => {
    vi.useFakeTimers()
    const page = installEnvironment({ heldResponseType: `init` })
    const settlements: Array<Settlement> = []
    const opened = track(
      `init`,
      openBrowserWASQLiteOPFSDatabase({
        databaseName: `oracle.sqlite`,
        timeoutMs: 0,
      }),
      () => `database`,
      settlements,
    )
    const worker = ControlledWorker.instances[0]!
    await Promise.resolve()
    expect(worker.heldResponseCount).toBe(1)

    await vi.advanceTimersByTimeAsync(60_000)
    expect(settlements).toEqual([])
    expect(worker.terminationCalls).toBe(0)
    worker.releaseHeldResponses()
    const database = (await opened).value!
    await database.close?.()
    expectDisposed(page, worker)
  })

  it.each([-1, 0.5, Number.POSITIVE_INFINITY, 2_147_483_648])(
    `rejects invalid open deadline %s before creating a worker`,
    async (timeoutMs) => {
      const page = installEnvironment({})
      await expect(
        openBrowserWASQLiteOPFSDatabase({
          databaseName: `oracle.sqlite`,
          timeoutMs,
        }),
      ).rejects.toMatchObject({
        name: `InvalidPersistedCollectionConfigError`,
      })
      expect(ControlledWorker.instances).toEqual([])
      expect(page.listenerCount).toBe(0)
    },
  )

  it(`stops observing the deadline and signal after open succeeds`, async () => {
    vi.useFakeTimers()
    const page = installEnvironment({})
    const controller = new AbortController()
    const database = await openBrowserWASQLiteOPFSDatabase({
      databaseName: `oracle.sqlite`,
      timeoutMs: 40,
      signal: controller.signal,
    })
    const worker = ControlledWorker.instances[0]!

    await vi.advanceTimersByTimeAsync(40)
    controller.abort()
    expect(worker.terminationCalls).toBe(0)
    await expect(database.execute(`SELECT 1`)).resolves.toEqual([
      { sql: `SELECT 1` },
    ])
    await database.close?.()
    expectDisposed(page, worker)
  })

  it(`marks pagehide aborts and post-pagehide closed errors without marking manual close`, async () => {
    const page = installEnvironment({ heldResponseType: `execute` })
    const database = await openBrowserWASQLiteOPFSDatabase({
      databaseName: `oracle.sqlite`,
    })

    const inFlight = database
      .execute(`SELECT 1`)
      .then(
        () => undefined,
        (error: unknown) => error,
      )
    await Promise.resolve()
    page.dispatchPageHide(false)

    const abortError = await inFlight
    expect(abortError).toMatchObject({
      name: `AbortError`,
      message: `The page is closing its SQLite connection`,
    })
    expect(isPageHideAbortError(abortError)).toBe(true)

    const postPageHideError = await database
      .execute(`SELECT 2`)
      .then(
        () => undefined,
        (error: unknown) => error,
      )
    expect(postPageHideError).toMatchObject({
      name: `SQLiteConnectionClosedError`,
      message: `Browser OPFS worker connection is closed`,
    })
    expect(isPageHideAbortError(postPageHideError)).toBe(true)

    await cleanupEnvironment()

    const manualPage = installEnvironment({})
    const manualDatabase = await openBrowserWASQLiteOPFSDatabase({
      databaseName: `manual.sqlite`,
    })
    await manualDatabase.close?.()
    manualPage.dispatchPageHide(false)

    const manualClosedError = await manualDatabase
      .execute(`SELECT 3`)
      .then(
        () => undefined,
        (error: unknown) => error,
      )
    expect(manualClosedError).toMatchObject({
      name: `SQLiteConnectionClosedError`,
      message: `Browser OPFS worker connection is closed`,
    })
    expect(isPageHideAbortError(manualClosedError)).toBe(false)
  })

  it(`does not crash ready collections or live queries when pagehide aborts an in-flight write`, async () => {
    const page = installEnvironment({})
    const database = await openBrowserWASQLiteOPFSDatabase({
      databaseName: `todos.sqlite`,
    })
    const worker = ControlledWorker.instances[0]!

    type TodoRow = { id: string; title: string }
    const rows = new Map<string, TodoRow>()
    const adapter = createTestPersistenceAdapter(database, rows, `write`)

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
          id: `todos-pagehide-write`,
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
      expect(todos.status).toBe(`ready`)
      expect(query.status).toBe(`ready`)

      ControlledWorker.behavior = { heldResponseType: `execute` }
      syncFns!.begin()
      syncFns!.write({
        type: `insert`,
        value: { id: `1`, title: `In-flight sync row` },
      })
      const committed = Promise.resolve(syncFns!.commit()).catch((error) => error)

      for (let i = 0; i < 10 && worker.heldResponseCount === 0; i++) {
        await Promise.resolve()
      }
      expect(worker.heldResponseCount).toBe(1)

      page.dispatchPageHide(false)
      await committed
      await Promise.resolve()
      await Promise.resolve()

      expect(todos.status).toBe(`ready`)
      expect(query.status).toBe(`ready`)
      expect(consoleError).not.toHaveBeenCalled()

      await query.cleanup()
      await todos.cleanup()
    } finally {
      consoleError.mockRestore()
    }
  })

  it(`does not crash loading collections or live queries when pagehide aborts startup SQLite work`, async () => {
    const page = installEnvironment({ heldResponseType: `execute` })
    const database = await openBrowserWASQLiteOPFSDatabase({
      databaseName: `loading-todos.sqlite`,
    })
    const worker = ControlledWorker.instances[0]!

    type TodoRow = { id: string; title: string }
    const rows = new Map<string, TodoRow>()
    const adapter = createTestPersistenceAdapter(database, rows, `read`)

    const consoleError = vi.spyOn(console, `error`).mockImplementation(() => {})
    try {
      const todos = createCollection(
        persistedCollectionOptions<TodoRow, string>({
          id: `todos-pagehide-loading`,
          getKey: (row) => row.id,
          persistence: { adapter },
        }),
      )
      const query = createLiveQueryCollection((q) =>
        q.from({ todo: todos }),
      )
      const subscription = query.subscribeChanges(() => {})

      for (let i = 0; i < 10 && worker.heldResponseCount === 0; i++) {
        await Promise.resolve()
      }
      expect(worker.heldResponseCount).toBe(1)
      expect(todos.status).toBe(`loading`)

      page.dispatchPageHide(false)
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

  it(`still crashes collections and logs live query errors when a connection closes manually`, async () => {
    installEnvironment({})
    const database = await openBrowserWASQLiteOPFSDatabase({
      databaseName: `manual-close-todos.sqlite`,
    })

    type TodoRow = { id: string; title: string }
    const rows = new Map<string, TodoRow>()
    const adapter = createTestPersistenceAdapter(database, rows, `write`)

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
          id: `todos-manual-close`,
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

      await database.close?.()
      syncFns!.begin()
      syncFns!.write({
        type: `insert`,
        value: { id: `1`, title: `Should fail loudly` },
      })
      await Promise.resolve(syncFns!.commit()).catch((error) => error)

      expect(todos.status).toBe(`crashed`)
      expect(query.status).toBe(`crashed`)
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringContaining(`Source collection 'todos-manual-close' crashed`),
      )

      await query.cleanup()
      await todos.cleanup()
    } finally {
      consoleError.mockRestore()
    }
  })
})

function createTestPersistenceAdapter<T extends Record<string, unknown>>(
  database: Awaited<ReturnType<typeof openBrowserWASQLiteOPFSDatabase>>,
  rows: Map<string, T>,
  mode: `read` | `write`,
): PersistenceAdapter {
  return {
    loadSubset: async () => {
      await database.execute(`SELECT id, title FROM todos`)
      return Array.from(rows.entries()).map(([key, value]) => ({
        key,
        value,
      }))
    },
    loadResumeSnapshot: async () => {
      if (mode === `read`) {
        await database.execute(`SELECT id, title FROM todos`)
      }
      return {
        rows: Array.from(rows.entries()).map(([key, value]) => ({
          key,
          value,
        })),
        keySet: { status: `consistent` },
        collectionMetadata: [],
        latestTerm: 0,
        latestSeq: 0,
        latestRowVersion: 0,
        resetEpoch: 0,
      }
    },
    applyCommittedTx: async (_target, tx) => {
      await database.execute(`INSERT INTO todos ...`)
      for (const mutation of tx.mutations) {
        if (mutation.type === `delete`) {
          rows.delete(String(mutation.key))
        } else {
          rows.set(String(mutation.key), mutation.value as T)
        }
      }
    },
    ensureIndex: async () => {},
  }
}
