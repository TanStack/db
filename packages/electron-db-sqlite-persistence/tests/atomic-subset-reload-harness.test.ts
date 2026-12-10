/** Controlled child events judge the actual parent-side receiving runner. */
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serialize } from 'node:v8'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import {
  atomicReloadResultPrefix,
  receiveAtomicSubsetReloadElectron,
  receiveElectronScenario,
} from './atomic-subset-reload-electron-driver'
import type { spawn } from 'node:child_process'
import type { AtomicReloadHistory } from '../../db-sqlite-persistence-core/tests/atomic-subset-reload-oracle'

const history: AtomicReloadHistory = {
  route: `notice`,
  demand: `filtered`,
  cut: `subset`,
  peerChange: `commit`,
  readMode: `legacy`,
  base: 1,
  limit: 1,
  offset: 0,
  descending: false,
  cursorRank: 1,
  firstGroup: `a`,
}
const result = { observations: [], reached: [] }
const payload = () =>
  `${atomicReloadResultPrefix}${serialize({ result, cleanupErrors: [] }).toString(`base64`)}\n`
const childFixture = (kill: () => boolean = () => true) =>
  Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: vi.fn(kill),
    pid: 1_234_567,
  })

const absent = () =>
  Object.assign(new Error(`no owned process`), { code: `ESRCH` })
beforeEach(() => {
  // Controlled process IDs never reach the operating system, even for probes.
  vi.spyOn(process, `kill`).mockImplementation(() => {
    throw absent()
  })
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

test.each([false, true])(
  `private result bytes take precedence over stdout (corrupt=%s)`,
  async (corrupt) => {
    const directory = mkdtempSync(join(tmpdir(), `electron-result-file-`))
    const child = childFixture()
    const spawnProcess = vi.fn(
      (
        _command: string,
        _args: ReadonlyArray<string>,
        _options?: { env?: NodeJS.ProcessEnv },
      ) => child,
    )
    const running = receiveElectronScenario<{
      retained: undefined
      cleanupErrors?: ReadonlyArray<string>
    }>(history, `/unused/build`, {
      spawnProcess: spawnProcess as unknown as typeof spawn,
      createDirectory: () => directory,
      hasXvfb: false,
    })
    const outcome = running.then(
      (value) => ({ kind: `result` as const, value }),
      (error: unknown) => ({ kind: `error` as const, error }),
    )
    const resultFile = join(directory, `result.v8`)
    expect(spawnProcess.mock.calls[0]?.[2]?.env?.ATOMIC_RELOAD_RESULT).toBe(
      resultFile,
    )
    writeFileSync(
      resultFile,
      corrupt
        ? Buffer.from(`incomplete result`)
        : serialize({ result: { retained: undefined }, cleanupErrors: [] }),
    )
    // A valid but different legacy frame and interleaved diagnostics cannot
    // substitute for or modify a metadata fixture's private result.
    child.stdout.emit(`data`, `${payload()}later Electron diagnostic\n`)
    child.emit(`close`, 0)
    const recorded = await outcome
    if (corrupt) {
      expect(recorded.kind).toBe(`error`)
      if (recorded.kind === `error`)
        expect(String(recorded.error)).toContain(`deserialize`)
    } else {
      expect(recorded).toEqual({
        kind: `result`,
        value: { retained: undefined, cleanupErrors: [] },
      })
      if (recorded.kind === `result`)
        expect(Object.hasOwn(recorded.value, `retained`)).toBe(true)
    }
    expect(existsSync(directory)).toBe(false)
  },
)

function errorsOf(error: unknown, seen = new Set<unknown>()): Array<unknown> {
  if (seen.has(error)) return []
  seen.add(error)
  return [
    error,
    ...(error instanceof AggregateError
      ? error.errors.flatMap((entry) => errorsOf(entry, seen))
      : []),
    ...(error instanceof Error && error.cause !== undefined
      ? errorsOf(error.cause, seen)
      : []),
  ]
}

test(`spawn refusal stays primary when directory cleanup also fails`, async () => {
  const child = childFixture()
  Object.assign(child, { pid: undefined })
  const refusal = new Error(`spawn refused exactly`)
  const removal = new Error(`directory removal failed exactly`)
  const running = receiveAtomicSubsetReloadElectron(history, `/unused/build`, {
    spawnProcess: vi.fn(() => child) as unknown as typeof spawn,
    createDirectory: () => `/unused/database`,
    removeDirectory: () => {
      throw removal
    },
    hasXvfb: false,
  })
  const outcome = running.catch((error: unknown) => error)
  child.emit(`error`, refusal)
  const recorded = await outcome
  expect(recorded).toBeInstanceOf(AggregateError)
  expect((recorded as AggregateError).cause).toBe(refusal)
  expect(errorsOf(recorded)).toContain(removal)
})

test.each([`timeout`, `result`] as const)(
  `keeps %s evidence and every failed termination diagnostic without removing an unproved owner`,
  async (ending) => {
    vi.useFakeTimers()
    const child = childFixture()
    const probeFailure = new Error(`group probe refused`)
    const termFailure = new Error(`SIGTERM refused`)
    const killFailure = new Error(`SIGKILL refused`)
    vi.spyOn(process, `kill`).mockImplementation((_pid, signal) => {
      throw signal === 0
        ? probeFailure
        : signal === `SIGTERM`
          ? termFailure
          : killFailure
    })
    const remove = vi.fn()
    const running = receiveAtomicSubsetReloadElectron(
      history,
      `/unused/build`,
      {
        spawnProcess: vi.fn(() => child) as unknown as typeof spawn,
        createDirectory: () => `/unused/database`,
        removeDirectory: remove,
        hasXvfb: false,
      },
    )
    const outcome = running.then(
      (value) => ({ kind: `result` as const, value }),
      (error: unknown) => ({ kind: `error` as const, error }),
    )
    try {
      if (ending === `timeout`) await vi.advanceTimersByTimeAsync(25_000)
      if (ending === `result`)
        child.stdout.emit(
          `data`,
          `${atomicReloadResultPrefix}${serialize({
            result: { ...result, cleanupErrors: [`inner diagnostic`] },
            cleanupErrors: [`envelope diagnostic`],
          }).toString(`base64`)}\n`,
        )
      child.emit(`exit`, ending === `result` ? 7 : null)
      child.emit(`close`, ending === `result` ? 7 : null)
      await vi.runAllTimersAsync()
      const recorded = await outcome
      const diagnostics =
        recorded.kind === `error`
          ? errorsOf(recorded.error).map(String).join(`\n`)
          : (recorded.value.cleanupErrors?.join(`\n`) ?? ``)
      for (const message of [
        `group probe refused`,
        `SIGTERM refused`,
        `SIGKILL refused`,
        `process-tree termination was not established`,
        `retained database directory`,
      ])
        expect(diagnostics).toContain(message)
      expect(remove).not.toHaveBeenCalled()
      if (ending === `timeout`) {
        expect(recorded.kind).toBe(`error`)
        if (recorded.kind === `error`) {
          expect((recorded.error as AggregateError).cause).toBeInstanceOf(Error)
          expect(String((recorded.error as AggregateError).cause)).toContain(
            `Electron atomic reload did not answer`,
          )
        }
      } else {
        expect(recorded.kind).toBe(`result`)
        if (recorded.kind === `result`) {
          expect(recorded.value.observations).toEqual(result.observations)
          expect(recorded.value.reached).toEqual(result.reached)
          for (const message of [
            `inner diagnostic`,
            `envelope diagnostic`,
            `Electron exited 7`,
          ])
            expect(diagnostics).toContain(message)
        }
      }
    } finally {
      child.emit(`close`, null)
      await vi.runAllTimersAsync()
      await outcome
    }
  },
)

test(`Electron result survives exit before the final stdout chunks close`, async () => {
  const child = childFixture()
  const remove = vi.fn()
  const running = receiveAtomicSubsetReloadElectron(history, `/unused/build`, {
    spawnProcess: vi.fn(() => child) as unknown as typeof spawn,
    createDirectory: () => `/unused/database`,
    removeDirectory: remove,
    hasXvfb: false,
  })
  let beforeClose: `pending` | `fulfilled` | `rejected` = `pending`
  void running.then(
    () => {
      beforeClose = `fulfilled`
    },
    () => {
      beforeClose = `rejected`
    },
  )
  child.emit(`exit`, 0)
  // No data event is allowed until a separate host task. This supplies the
  // precise documented event order, rather than depending on pipe timing.
  await new Promise<void>((resolve) => setImmediate(resolve))
  const atExit = beforeClose
  const bytes = payload()
  child.stdout.emit(`data`, bytes.slice(0, 25))
  child.stdout.emit(`data`, bytes.slice(25))
  child.emit(`close`, 0)
  const outcome = await running.then(
    (value) => ({ kind: `fulfilled`, value }),
    (error: unknown) => ({ kind: `rejected`, error }),
  )
  expect(atExit).toBe(`pending`)
  expect(outcome).toEqual({
    kind: `fulfilled`,
    value: { ...result, cleanupErrors: [] },
  })
  expect(remove).toHaveBeenCalledOnce()
})

test(`Electron spawn refusal preserves its error and removes the empty directory`, async () => {
  const child = childFixture()
  Object.assign(child, { pid: undefined })
  const remove = vi.fn()
  const refusal = new Error(`spawn refused`)
  const running = receiveAtomicSubsetReloadElectron(history, `/unused/build`, {
    spawnProcess: vi.fn(() => child) as unknown as typeof spawn,
    createDirectory: () => `/unused/database`,
    removeDirectory: remove,
    hasXvfb: false,
  })
  const outcome = running.catch((error: unknown) => error)
  child.emit(`error`, refusal)
  expect(await outcome).toBe(refusal)
  expect(remove).toHaveBeenCalledOnce()
})

test.each([false, true])(
  `Electron timeout stops the process tree before database removal (xvfb=%s)`,
  async (xvfb) => {
    vi.useFakeTimers()
    let descendantAlive = true
    const child = childFixture(() => {
      if (!xvfb) descendantAlive = false
      return true
    })
    const remove = vi.fn()
    // A future process-group signal is observed, never sent to a real pid.
    // The old wrapper-only child.kill cannot terminate this descendant.
    const kill = vi.spyOn(process, `kill`).mockImplementation((pid, signal) => {
      if (
        pid === (process.platform === `win32` ? child.pid : -child.pid) &&
        signal !== 0
      )
        descendantAlive = false
      if (signal === 0 && !descendantAlive) throw absent()
      return true
    })
    const running = receiveAtomicSubsetReloadElectron(
      history,
      `/unused/build`,
      {
        spawnProcess: vi.fn(() => child) as unknown as typeof spawn,
        createDirectory: () => `/unused/database`,
        removeDirectory: remove,
        hasXvfb: xvfb,
      },
    )
    let settled = false
    const outcome = running.then(
      () => {
        settled = true
        return undefined
      },
      (error: unknown) => {
        settled = true
        return error
      },
    )
    try {
      await vi.advanceTimersByTimeAsync(25_000)
      const beforeClose = {
        descendantAlive,
        settled,
        directoryRemoved: remove.mock.calls.length > 0,
      }
      child.stdout.emit(`data`, payload())
      child.emit(`exit`, null)
      child.emit(`close`, null)
      await vi.advanceTimersByTimeAsync(25)
      const error = await outcome
      expect(beforeClose).toEqual({
        descendantAlive: false,
        settled: false,
        directoryRemoved: false,
      })
      expect(error).toBeInstanceOf(Error)
      expect(String(error)).toContain(`Electron atomic reload did not answer`)
      expect(remove).toHaveBeenCalledOnce()
    } finally {
      child.emit(`close`, null)
      kill.mockRestore()
      vi.useRealTimers()
    }
  },
)

test.each(
  [false, true].flatMap((xvfb) =>
    ([`timeout`, `result`] as const).map((ending) => ({ xvfb, ending })),
  ),
)(
  `root close does not release a resistant process group (xvfb=$xvfb, ending=$ending)`,
  async ({ xvfb, ending }) => {
    vi.useFakeTimers()
    const child = childFixture()
    let groupAlive = true
    const signals: Array<number | string | undefined> = []
    const kill = vi.spyOn(process, `kill`).mockImplementation((pid, signal) => {
      expect(pid).toBe(process.platform === `win32` ? child.pid : -child.pid)
      if (!groupAlive) throw absent()
      if (signal !== 0) signals.push(signal)
      if (signal === `SIGKILL`) groupAlive = false
      return true
    })
    const remove = vi.fn(() => {
      expect(groupAlive).toBe(false)
    })
    const running = receiveAtomicSubsetReloadElectron(
      history,
      `/unused/build`,
      {
        spawnProcess: vi.fn(() => child) as unknown as typeof spawn,
        createDirectory: () => `/unused/database`,
        removeDirectory: remove,
        hasXvfb: xvfb,
      },
    )
    let settled = false
    const outcome = running
      .then(
        (value) => ({ kind: `result` as const, value }),
        (error: unknown) => ({ kind: `error` as const, error }),
      )
      .finally(() => {
        settled = true
      })
    try {
      if (ending === `timeout`) await vi.advanceTimersByTimeAsync(25_000)
      child.emit(`exit`, ending === `result` ? 0 : null)
      if (ending === `result`) child.stdout.emit(`data`, payload())
      child.emit(`close`, ending === `result` ? 0 : null)
      await vi.advanceTimersByTimeAsync(0)
      expect({
        settled,
        removed: remove.mock.calls.length,
        groupAlive,
      }).toEqual({
        settled: false,
        removed: 0,
        groupAlive: true,
      })
      await vi.advanceTimersByTimeAsync(1_000)
      const recorded = await outcome
      expect(signals).toEqual([`SIGTERM`, `SIGKILL`])
      expect(remove).toHaveBeenCalledOnce()
      if (ending === `timeout`) {
        expect(recorded.kind).toBe(`error`)
        if (recorded.kind === `error`)
          expect(String(recorded.error)).toContain(
            `Electron atomic reload did not answer`,
          )
      } else
        expect(recorded).toEqual({
          kind: `result`,
          value: { ...result, cleanupErrors: [] },
        })
    } finally {
      groupAlive = false
      child.emit(`close`, null)
      await vi.runAllTimersAsync()
      await outcome
      kill.mockRestore()
    }
  },
)
